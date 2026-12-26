import { clock } from "../lib/clock"
import { brainWeather } from "./mock-weather"
import { dayScene, sampleWeather } from "./mock-day"
import { mockMailOffers, mockMailUpdates } from "./mock-mail"
import { mockOldMail, mockRecentMail } from "./mock-recent"
import { active } from "./connections"
import { worstCase } from "./mock-worst"
import { frames, HOUR, MIN, seed, stoppedAt, type MockMode } from "./mock-seed"
import type { ActivityItem, CalEvent, Confirm, Device, DeviceState, FeedItem, Inbound, MailRow, Mark, NewEvent, NewTask, Outbound, Place, PlanUsage, Run, ScanFrame, Task, TaughtSender, Turn } from "./types"

/** A Pro home this month at the given share of its budget, with Live minutes a little behind; ?plan=trial makes it a trial with 5 days left. */
function planUsage(percent: number, month = new Date(clock()).toISOString().slice(0, 7)): PlanUsage {
  const trial = globalThis.location?.search.includes("plan=trial")
  const limit = trial ? 900 : 6000
  const minutes = trial ? 90 : 700
  return { plan: trial ? "trial" : "pro", month, budget: { cents: Math.round((limit * percent) / 100), limit }, today: { cents: 140, guard: 600 }, speed: { cents: 0, allowance: 150 }, tasks: Math.round(percent * 1.4), percent, live: { seconds: Math.round(minutes * 60 * percent * 0.0068), limit: minutes * 60 }, ends_at: trial ? clock() + 4.6 * 86_400_000 : undefined }
}

/** Events on other days, which only a ⌘K search reaches. */
const farEvents = (now: number, calendar: string): CalEvent[] => ([
  [-210, "Dentist cleaning", "450 Sutter St"], [34, "Dentist follow-up", "450 Sutter St"], [-40, "Dinner with Jordan", "Nopa"], [12, "Dinner with Jordan", "Zazie"], [430, "Lease renewal dinner", "Souvla"],
] as const).map(([days, title, place], n) => {
  const today = new Date(now)
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate() + days, 18).getTime()
  return { id: `googlecalendar:far-${n}`, calendar, title, place, start, end: start + HOUR }
})

const deskSteps = ["Reading Wirecutter's pick", "Checking prices on Amazon", "Reading r/StandingDesk", "Writing the note"]

/** A typical home: this Mac, a PC that's on, an iPhone asleep for 4 minutes. The TV is the Mac's paired TV (settings.tv), not a device. */
function homeDevices(): Device[] {
  const now = clock()
  return [
    { id: "mac", kind: "mac", name: "Karanvir's MacBook Pro", online: true, this: true, linked_at: now - 41 * 86_400_000 },
    { id: "pc", kind: "windows", name: "Karanvir's PC", computer: "KARANVIR-PC", online: true, linked_at: now - 2 * 86_400_000 },
    { id: "phone", kind: "ios", name: "Karanvir's iPhone", online: false, seen_at: now - 4 * MIN, linked_at: now - 9 * 86_400_000 },
  ]
}
/** The Fire TV reads and sets a level out of 15; the Mac plays Spotify. */
function homeStates(): Record<string, DeviceState> {
  return {
    tv: { device_id: "tv", playing: { app: "YouTube", title: "lofi hip hop radio – beats to relax/study to" }, volume: { level: 6, max: 15, muted: false }, power: true, can: { playback: true, volume: "level", mute: "state", power: true } },
    mac: { device_id: "mac", playing: { app: "Spotify", title: "Deep Focus", paused: true }, volume: { level: 42, max: 100 }, can: { playback: true, skip: true, volume: "level", mute: "state" } },
  }
}

export abstract class MockSession {
  private listeners = new Set<(message: Inbound) => void>()
  private timers = new Set<ReturnType<typeof setTimeout>>()
  protected data = seed(clock())
  private checkedMail = false
  /** The brain prefetches weather after ready; the preview starts it as the page loads. */
  private gallery = typeof location !== "undefined" && new URLSearchParams(location.search).get("gallery") === "notes"
  private prefetched = this.gallery || import.meta.env.MODE === "day-strip" ? null : brainWeather(this.data.place).catch(() => null)
  private learning = true
  private hidden = new Set<string>()
  private drafted = new Set<string>()
  private muted: { app: string; id: string; name: string }[] = []
  private taught: (TaughtSender & { item: string; was?: boolean })[] = []
  private taughtSenders(): TaughtSender[] {
    return [...new Set(this.taught.map(({ id }) => id))].flatMap((id) => {
      const [last, earlier] = this.taught.filter((one) => one.id === id).reverse()
      return earlier && last.needs === earlier.needs ? [{ box: last.box, app: last.app, id, name: last.name, needs: last.needs }] : []
    })
  }
  private mailRows() {
    const said = new Map(this.taught.map(({ item, needs }) => [item, needs]))
    return mockRecentMail(clock()).map((row): MailRow => said.has(row.id) ? { ...row, matters: said.get(row.id)!, reply_expected: said.get(row.id) ? row.reply_expected : false, ...(said.get(row.id) ? { needed: "said" as const } : {}) } : row)
  }
  private calRange = { from: 0, to: 0 }
  private calendarDelete?: { confirm: string; event: Pick<CalEvent, "id" | "calendar"> }
  private feedItems() {
    const said = new Map(this.taught.map(({ item, needs }) => [item, needs]))
    const added = this.mailRows().filter((row) => row.needed && !this.hidden.has(row.id)).map((row): FeedItem => ({ ...row, reply_expected: undefined, why: "You said this needs you", rank: -1 }))
    return [...added, ...this.data.feed].filter((f) => said.get(f.id) !== false && !this.hidden.has(f.id) && !this.muted.some((m) => m.app === f.app && m.id === (f.from?.id ?? f.from?.name))).map((f) => (this.drafted.has(f.id) || f.kind === "waiting" || f.kind === "promised" ? f : { ...f, draft: undefined }))
  }
  private cardMade = new Map<string, string>()

  /** A card's calendar add, answered the way each half answers it: the Mac with its event id, the brain with an activity id. */
  private cardEvent(id: string, fields: NewEvent, recheck = false) {
    const d = this.data
    const mac = fields.calendar.startsWith("mac:")
    const ref = fields.notes?.match(/Remy ref [0-9a-f]{6}/)?.[0]
    const same = d.events.find((e) => e.calendar === fields.calendar && e.title.trim().toLowerCase() === fields.title.trim().toLowerCase() && e.start === fields.start && e.end === fields.end
      && (!ref || e.notes?.includes(ref)))
    const receipt = recheck ? { request: id } : {}
    if (same) return this.emit({ type: "ok", id, made: { ...receipt, ...(mac ? { id: same.id } : {}), activity: `a-${same.id}`, existing: true, verified: true, undo: false } }, 220)
    const event: CalEvent = { ...fields, id: `${mac ? "mac:" : ""}ev-${clock()}-${Math.random().toString(36).slice(2, 6)}` }
    d.events = [...d.events, event]
    const activity = `a-${event.id}`
    this.cardMade.set(activity, event.id)
    this.addActivity({ id: activity, at: clock(), app: mac ? "Calendar" : "Remy", text: `Added “${event.title}”`, undoable: false, verified: true })
    this.emit({ type: "ok", id, made: { ...receipt, ...(mac ? { id: event.id } : {}), activity, verified: true, undo: !recheck || fields.calendar === "remy" } }, 220)
    this.emitCalendar(undefined, 0)
  }

  private cardTask(id: string, fields: NewTask) {
    const d = this.data
    const mac = fields.list.startsWith("mac:")
    const { alert: _alert, ...rest } = fields
    const task: Task = { ...rest, id: `${mac ? "mac:" : ""}task-${clock()}-${Math.random().toString(36).slice(2, 6)}` }
    d.tasks = [...d.tasks, task]
    const activity = `a-${task.id}`
    this.cardMade.set(activity, task.id)
    this.addActivity({ id: activity, at: clock(), app: mac ? "Reminders" : "Remy", text: `Added “${task.title}”`, undoable: false, verified: true })
    this.emit({ type: "ok", id, made: { ...(mac ? { id: task.id } : {}), activity, verified: true, undo: true } }, 220)
    this.emit({ type: "tasks", lists: d.lists, tasks: d.tasks }, 0)
  }

  private emitCalendar(id?: string, delay = 260, checkToday = false, deleted?: true) {
    const { from, to } = this.calRange
    const calendars = checkToday ? this.data.calendars.map(c => ({ ...c, manual: true })) : this.data.calendars
    const checks = this.data.calendars.filter(c => c.connection_key).map(c => ({ slug: c.source, key: c.connection_key, status: "ok" as const, checked_at: clock() }))
    this.emit({ type: "calendar", id, from, to, checks, calendars, events: this.data.events.filter((e) => e.end >= from && e.start <= to), ...(checkToday && { incomplete: [] }), deleted }, delay)
  }
  mode: MockMode = "live"
  private mailScene = ""
  private scanScene = ""
  private scan?: ScanFrame
  protected travelProfileAsked = false
  private paused = false
  failWrites = false
  private failTaskRead = false
  private failMemorySearch = false
  private usage: PlanUsage | null = planUsage(45)

  subscribe(listener: (message: Inbound) => void) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  protected emit(message: Inbound, delay = 140) {
    const timer = setTimeout(() => {
      this.timers.delete(timer)
      this.listeners.forEach((listener) => listener(message))
    }, delay)
    this.timers.add(timer)
  }

  protected devices: Device[] = homeDevices()
  protected failDeviceList = new URLSearchParams(globalThis.location?.search).get("devices") === "error"
  protected states: Record<string, DeviceState> = homeStates()
  /** First run skipped email: no mail app, so Home leads with Connect your email; connecting Gmail takes it away. */
  emailSkipped() {
    const d = this.data
    d.apps = d.apps.filter((a) => a.slug !== "gmail" && a.slug !== "outlook")
    d.feed = d.feed.filter((f) => f.app !== "gmail")
    const mail = d.confirms.filter((c) => /^(mail|gmail|outlook)$/i.test(c.app ?? ""))
    for (const confirm of mail) this.emit({ type: "confirm.cleared", id: confirm.id, outcome: "no" }, 0)
    d.confirms = d.confirms.filter((c) => !mail.includes(c))
    d.settings = { ...d.settings, connect_email: true }
    this.emit({ type: "settings", settings: d.settings }, 0)
    this.emit({ type: "apps", apps: d.apps }, 0)
    this.emit({ type: "feed", items: this.feedItems() }, 0)
  }

  /** break-ui: the longest names, a device still setting up, one asleep for weeks, a Roku-style TV (steps, mute toggle) paused on a long title. */
  worstDevices() {
    const now = clock()
    this.devices = [
      { id: "mac", kind: "mac", name: "Aleksandra Wiśniewska-Kowalczyk's MacBook Pro (16-inch, 2025)", online: true, this: true, linked_at: now - 400 * 86_400_000 },
      { id: "pc", kind: "windows", name: "DESKTOP-7F3K2QH", online: true, linked_at: now - 86_400_000 },
      { id: "jo", kind: "ios", name: "Jo", online: true, linked_at: now - 3 * 86_400_000 },
      { id: "jp", kind: "ios", name: "アレクサンドラのiPhone 17 Pro Max", online: false, seen_at: now - 23 * 86_400_000, linked_at: now - 90 * 86_400_000 },
      { id: "new", name: "New device", linked_at: now - 30_000 },
      { id: "studio", kind: "mac", name: "Studio", online: false, linked_at: now - 9 * 86_400_000 },
    ]
    this.states = { ...this.states, tv: { device_id: "tv", playing: { app: "Prime Video", title: "The Lord of the Rings: The Rings of Power — Season 2, Episode 8: “Shadow and Flame” (Extended Director's Cut)", paused: true }, volume: { muted: true }, power: true, can: { playback: true, volume: "steps", mute: "toggle", power: true } } }
    this.data.settings = { ...this.data.settings, tv: { on: true, revision: "worst", tv: { name: "Living Room TV (Fire TV Stick 4K Max, 2nd gen)", host: "192.168.1.40" } } }
    this.emit({ type: "settings", settings: this.data.settings }, 0)
    this.emit({ type: "device.state", states: Object.values(this.states) }, 0)
    this.emit({ type: "devices", devices: this.devices }, 0)
    this.manyRuns()
  }
  /** Gmail's connection expires: it signs out, its items leave Needs you, and Home shows the one card at the top. */
  signOut(slug = "gmail") {
    this.data.apps = this.data.apps.map((a) => (a.slug === slug ? { ...a, status: "needs_auth", error: "Sign-in expired", stopped_at: clock(), account: undefined, lost: [{ account: a.account, stopped_at: clock() }] } : a))
    this.data.feed = this.data.feed.filter((f) => f.app !== slug)
    this.emit({ type: "apps", apps: this.data.apps }, 0)
    this.emit({ type: "feed", items: this.feedItems() }, 0)
  }

  /** Nothing is waiting on him: Home says which apps it checked instead of sitting empty. */
  quietDay() {
    for (const confirm of this.data.confirms) this.emit({ type: "confirm.cleared", id: confirm.id, outcome: "no" }, 0)
    this.data.feed = []
    this.data.confirms = []
    this.emit({ type: "feed", items: [] }, 0)
  }

  private retries = 0

  /** The Mac's reconnect loop while Remy's servers are out of reach: 10 s, then 20 s, then every 30 s. */
  private retryLoop(delay = 10_000, loop = ++this.retries) {
    if (this.mode !== "offline" || loop !== this.retries) return
    this.emit({ type: "connection", state: "connecting", retry_at: Date.now() + delay }, 0)
    this.later(() => this.retryLoop(Math.min(delay * 2, 30_000), loop), delay)
  }

  /** The brain's devices push when a device connects or drops: flips the PC. */
  togglePC() {
    this.devices = this.devices.map((x) => (x.id !== "pc" ? x : x.online ? { ...x, online: false, seen_at: clock() } : { ...x, online: true, seen_at: undefined }))
    this.emit({ type: "devices", devices: this.devices }, 0)
  }

  protected later(fn: () => void, delay: number) {
    const timer = setTimeout(() => {
      this.timers.delete(timer)
      fn()
    }, delay)
    this.timers.add(timer)
  }

  /** A running scan reads in steps, then lands with the offers it found. */
  private playScan() {
    const scan = this.scan
    if (!scan || scan.state !== "running") return
    const found = this.data.suggestions.length ? this.data.suggestions : seed(clock()).suggestions.filter((s) => s.kind !== "brief").slice(0, 3)
    ;[[38, 0], [96, 1], [131, 2]].forEach(([read, hits], i) => this.later(() => {
      if (this.scan?.scan !== scan.scan) return
      this.scan = { ...this.scan, read, found: hits, ...(hits && !this.scan.first_offer_at ? { first_offer_at: clock() } : {}) }
      this.emit({ type: "scan", ...this.scan }, 0)
    }, 1_400 * (i + 1)))
    this.later(() => {
      if (this.scan?.scan !== scan.scan) return
      this.scan = { ...this.scan, state: "done", read: 148, found: found.length }
      this.data.suggestions = found
      this.emit({ type: "suggestions", suggestions: found, used: found.length }, 0)
      this.emit({ type: "scan", ...this.scan }, 0)
    }, 5_600)
  }

  setMode(mode: MockMode, mailScene = "", scanScene = "") {
    this.timers.forEach(clearTimeout)
    this.timers.clear()
    this.mode = mode
    this.mailScene = mailScene
    this.travelProfileAsked = false
    this.data = seed(clock(), mode)
    this.failTaskRead = this.failMemorySearch = mode === "lists"
    if (import.meta.env.MODE === "day-strip") {
      dayScene(this.data, clock())
      this.drafted = new Set(this.data.feed.filter(item => item.draft).map(item => item.id))
    }
    if (mode === "lists") {
      this.data.feed = this.data.feed.filter((f) => f.id !== "promise:sam-deck")
      this.data.tasks = this.data.tasks.filter((t) => !t.done).map((t) => ({ ...t, due: undefined, due_all_day: undefined }))
      this.data.facts.push({ id: "checkout-note", kind: "note", source: "saved", at: clock(), text: "Checkout retries: preserve the existing order ID." })
      this.data.turns.push({ id: "checkout-turn", who: "you", conversation: "checkout", at: clock(), text: "Check the checkout retries before release." })
    }
    this.calendarDelete = undefined
    this.devices = homeDevices()
    this.states = homeStates()
    if (mode === "empty") {
      this.devices = this.devices.filter((x) => x.this)
      this.states = { mac: { ...this.states.mac, playing: undefined } }
      this.data.settings = { ...this.data.settings, tv: { on: false }, login: "approval", apps: this.data.settings.apps.map((a) => ({ ...a, granted: a.app === "Microphone" || a.app === "Accessibility" })) }
      this.data = { ...this.data, facts: [], older: [], turns: [], agenda: [], activity: [], runs: [], confirms: [], suggestions: [], quick: [], apps: [], feed: [], calendars: this.data.calendars.filter((c) => c.source === "remy"), events: [], lists: this.data.lists.filter((l) => l.source === "remy").map((l) => ({ ...l, default: true })), tasks: [] }
    }
    if (mode === "worst") this.data = worstCase(this.data, clock())
    this.checkedMail = false
    if (mode === "connections") {
      const gmail = { slug: "gmail", name: "Gmail", status: "connected" as const, accounts: [
        { account: "Personal", status: "connected" as const, key: "a".repeat(64) },
        { account: "Work", status: "connected" as const, key: "b".repeat(64) },
      ] }
      const discord = { slug: "discord", name: "Discord", status: "needs_auth" as const, accounts: [
        { account: "Studio", status: "needs_auth" as const, key: "c".repeat(64), stopped_at: stoppedAt(clock()) },
      ] }
      this.data = { ...this.data, apps: [gmail, discord], turns: [], runs: [], confirms: [], feed: [], suggestions: [],
        calendars: this.data.calendars.filter(c => c.source === "mac"), events: [] }
    }
    if (mailScene) {
      this.data = { ...this.data, turns: [], older: [], runs: [], confirms: [],
        settings: mailScene === "inbox" ? { ...this.data.settings, epoch: "demo-inbox", account_key: "demo-inbox" } : this.data.settings,
        feed: mailScene === "inbox" ? [{ id: "gmail:review-trip", kind: "reply", app: "gmail", at: clock(), title: "Flight itinerary",
          snippet: "Check the departure details in your itinerary.", from: { name: "Trip desk" }, reply_expected: null }] : [],
        suggestions: mockMailOffers(mailScene, clock()) }
    }
    this.scanScene = scanScene
    this.scan = undefined
    if (scanScene) {
      const at = clock()
      const found = scanScene === "partial" ? 2 : scanScene === "found" ? 3 : 0
      const state = scanScene === "found" || scanScene === "nothing" ? "done" : scanScene === "running" ? "running" : scanScene
      this.scan = { scan: "scan-preview", source: "gmail", state: state as ScanFrame["state"], read: scanScene === "running" ? 0 : scanScene === "failed" ? 0 : scanScene === "partial" ? 61 : 148, found, window_days: 14, started_at: at - 4_000, connected_at: at - 5_000, deadline_at: at + 56_000, ...(scanScene === "partial" || scanScene === "failed" ? { retry: true as const } : {}) }
      const offers = this.data.suggestions.filter((s) => s.kind !== "brief")
      this.data.suggestions = scanScene === "running" ? [] : offers.slice(0, found)
    }
    this.usage = mode === "empty" ? null : planUsage(45)
    this.learning = true
    this.hidden.clear()
  }

  /** The brain's once-a-month notice at 80%. A home without a plan never gets one. */
  planNotice() {
    if (!this.usage) return
    this.usage = planUsage(80, this.usage.month)
    this.emitUsage("usage.notice")
  }

  /** The month's budget is used up: tasks pause until the plan renews. */
  planUsedUp() {
    if (!this.usage) return
    this.usage = planUsage(100, this.usage.month)
    this.emitUsage("usage.paused")
  }

  private emitUsage(type: "usage.notice" | "usage.paused") {
    const usage = this.usage!
    const [year, month] = usage.month.split("-").map(Number)
    this.emit({ type, usage, resets_at: Date.UTC(year, month, 1) }, 200)
  }

  private async locate() {
    if (this.gallery) return
    const fallback = this.data.place
    if (import.meta.env.MODE === "day-strip") {
      this.emit({ type: "place", ...fallback }, 0)
      if (this.mode !== "offline") this.emit({ type: "weather", ...sampleWeather(clock()) }, 0)
      return
    }
    let place: Place
    try {
      const res = await fetch("./geo")
      const geo = res.ok ? await res.json() as Partial<Place> : undefined
      place = geo?.city && typeof geo.lat === "number" ? { ...fallback, ...geo, source: "ip" } : fallback
    } catch {
      place = fallback
    }
    this.emit({ type: "place", ...place }, 0)
    if (this.mode === "offline") return
    const near = Math.abs(place.lat - this.data.place.lat) < 0.3 && Math.abs(place.lon - this.data.place.lon) < 0.3
    const weather = await (near ? this.prefetched : brainWeather(place).catch(() => null))
    if (weather) this.emit({ type: "weather", ...weather, place: { city: place.city, source: place.source } }, 0)
  }

  protected handleConnection(message: Outbound) {
    const d = this.data
    switch (message.type) {
      case "reconnect":
        if (this.mode !== "offline") return this.emit({ type: "connection", state: "online" }, 220)
        this.retries++
        this.emit({ type: "connection", state: "connecting", retry_at: Date.now() }, 0)
        return this.later(() => this.retryLoop(1_000), 700)
      case "hello":
        if (this.mode === "offline") {
          this.later(() => this.retryLoop(), 300)
          this.emit({ type: "settings", settings: d.settings }, 0)
          this.emit({ type: "agenda", items: d.agenda }, 0)
          this.emit({ type: "activity", items: d.activity }, 0)
          void this.locate()
          return
        }
        this.emit({ type: "connection", state: "online" }, 220)
        this.emit({ type: "features", types: ["memory.remember", "feed.detail", "feed.find", "calendar.find", "mail.teach", "event.rsvp", "suggestion.feedback", "run.review", "usage.get", "devices.link", "task.help", "task.errand", ...(this.scanScene ? ["scan.connect"] : [])] }, 0)
        void this.locate()
        this.later(() => this.emit({ type: "settings", settings: d.settings }, 0), 60)
        this.emit({ type: "agenda", items: d.agenda }, 90)
        this.emit({ type: "activity", items: d.activity }, 90)
        this.emit({ type: "quick", items: d.quick }, 120)
        this.emit({ type: "paused", paused: this.paused }, 60)
        d.runs.forEach((run) => this.emit({ type: "run", ...run }, 260))
        this.playScan()
        d.confirms.forEach((confirm) => {
          this.later(() => { if (d.confirms.includes(confirm)) this.emit({ type: "confirm", ...confirm }, 0) }, 280)
          this.later(() => this.clearConfirm(confirm.id, "expired"), confirm.expires_at - clock())
        })
        if (d.runs.some((r) => r.id === "run-desk")) this.tickDesk(0)
        return
      case "scan.status":
        return this.emit(this.scan ? { type: "scan", id: message.id, ...this.scan } : { type: "ok", id: message.id }, 160)
      case "scan.retry": {
        if (!this.scan?.retry || this.scan.scan !== message.scan) return this.emit({ type: "error", id: message.id, error: "That scan is no longer available. Reconnect the app to try again." }, 200)
        const at = clock()
        this.scan = { ...this.scan, scan: `scan-preview-${at}`, state: "running", read: 0, found: 0, started_at: at, deadline_at: at + 60_000, retry: undefined }
        this.emit({ type: "scan", id: message.id, ...this.scan }, 200)
        return this.playScan()
      }
      case "pause":
        this.paused = message.on
        return this.emit({ type: "paused", paused: message.on }, 120)
      case "usage.get":
        return this.emit({ type: "usage", id: message.id, usage: this.usage }, 180)
    }
  }

  protected handleHistory(message: Outbound) {
    const d = this.data
    switch (message.type) {
      case "history.get":
        if (this.mode === "offline") return this.emit({ type: "error", id: message.id, error: "History is unavailable while Remy is offline." }, 500)
        if (!message.before) return this.emit({ type: "history", id: message.id, turns: d.turns, more: d.older.length > 0 }, 380)
        return this.emit({ type: "history", id: message.id, turns: d.older, more: false }, 650)
      case "history.delete": {
        const ids = [...d.turns, ...d.older].filter((t) => (message.turns ?? []).includes(t.id) || t.conversation === message.conversation).map((t) => t.id)
        d.turns = d.turns.filter((t) => !ids.includes(t.id))
        d.older = d.older.filter((t) => !ids.includes(t.id))
        return this.emit({ type: "history.deleted", id: message.id, turns: ids }, 200)
      }
      case "memory.list":
        if (this.mode === "offline") return this.emit({ type: "error", id: message.id, error: "Memory is unavailable while Remy is offline." }, 500)
        {
          const q = message.query?.trim().toLowerCase()
          if (q && this.failMemorySearch) {
            this.failMemorySearch = false
            return this.emit({ type: "error", id: message.id, error: "Couldn't search memory." }, 180)
          }
          return this.emit({ type: "memory", id: message.id, facts: q ? d.facts.filter((f) => f.text.toLowerCase().includes(q)) : d.facts, learning: this.learning }, q ? 180 : 420)
        }
      case "memory.remember": {
        if (this.mode === "offline") return this.emit({ type: "error", id: message.id, error: "Memory is offline." })
        const remembered = `fact-${Date.now()}`
        d.facts = [{ id: remembered, source: "saved", fromNote: true, kind: "note", text: message.text, at: clock() }, ...d.facts.filter(f => f.text !== message.text)]
        return this.emit({ type: "memory", id: message.id, facts: d.facts, learning: this.learning, remembered }, 260)
      }
      case "memory.update":
        d.facts = d.facts.map((f) => (f.id === message.fact ? { ...f, text: message.text, at: clock() } : f))
        return this.emit({ type: "memory", id: message.id, facts: d.facts, learning: this.learning }, 260)
      case "memory.forget": {
        const ids = message.ids ?? []
        const about = message.about?.toLowerCase()
        const kept = ids === "all" ? [] : d.facts.filter((f) => !ids.includes(f.id) && !(about && f.text.toLowerCase().includes(about)))
        const forgotten = d.facts.length - kept.length
        d.facts = kept
        if (ids === "all") {
          const turns = [...d.older, ...d.turns].map((t) => t.id)
          d.turns = []
          d.older = []
          this.emit({ type: "history.deleted", turns }, 220)
        }
        return this.emit({ type: "memory", id: message.id, facts: d.facts, learning: this.learning, forgotten }, 260)
      }
      case "memory.learning":
        this.learning = message.on
        return this.emit({ type: "memory", id: message.id, facts: d.facts, learning: this.learning }, 200)
    }
  }

  protected handleFeed(message: Outbound) {
    const d = this.data
    switch (message.type) {
      case "feed.get":
        if (this.mode === "offline") return this.emit({ type: "error", id: message.id, error: "Can't check your apps while Remy is offline." }, 400)
        if (this.mode === "connections") {
          const checks = d.apps.flatMap(a => a.accounts?.filter(account => account.status === "connected" && a.slug === "gmail").map(({ key, account }) => ({
            slug: a.slug, key, checked_at: clock(), last_success: clock() - HOUR, status: !this.checkedMail && account === "Work" ? "partial" as const : "ok" as const,
          })) ?? [])
          this.checkedMail = true
          return this.emit({ type: "feed", id: message.id, items: d.feed, checks, partial: checks.filter(c => c.status === "partial").map(c => c.slug) }, 500)
        }
        return this.later(() => this.emit({ type: "feed", id: message.id, items: this.feedItems(), ...(this.mode === "live" && !this.mailScene ? { mail: this.mailRows() } : {}), updates: mockMailUpdates(this.mailScene), partial: this.mode === "live" && !this.mailScene ? d.apps.filter((a) => a.status === "connected" && !d.feed.some((f) => f.app === a.slug)).slice(0, 1).map((a) => a.slug) : undefined }, 0), 700)
      case "feed.find": {
        const words = message.query.toLowerCase().split(/\s+/)
        const items = [...mockRecentMail(clock()), mockOldMail(clock())].filter((row) => words.every((word) => [row.title, row.from?.name, row.snippet].some((part) => part?.toLowerCase().includes(word))))
        return this.emit({ type: "feed.found", id: message.id, items }, 600)
      }
      case "feed.draft":
        message.items.forEach((i) => this.drafted.add(i))
        return this.emit({ type: "feed", id: message.id, items: this.feedItems() }, 2200)
      case "feed.mutes":
        return this.emit({ type: "feed.mutes", id: message.id, senders: this.muted, taught: this.taughtSenders() }, 160)
      case "feed.unmute":
        if (message.taught) this.taught = this.taught.filter((one) => !(one.box === message.taught && one.id === message.sender))
        else this.muted = this.muted.filter((m) => !(m.app === message.app && m.id === message.sender))
        this.emit({ type: "feed.mutes", id: message.id, senders: this.muted, taught: this.taughtSenders() }, 120)
        return this.emit({ type: "feed", id: message.id, items: this.feedItems() }, 160)
      case "feed.send": {
        const sent: string[] = []
        const failed: { item: string; error: string }[] = []
        message.replies.forEach((r) => {
          const item = d.feed.find((f) => f.id === r.item)
          if (!item || this.hidden.has(r.item) || !r.text.trim()) {
            failed.push({ item: r.item, error: "That reply couldn't be sent." })
            return
          }
          this.hidden.add(r.item)
          sent.push(r.item)
          this.addActivity({ id: `a-${r.item}`, at: clock(), app: item.app === "slack" ? "Slack" : "Gmail", text: `Replied to ${item.from?.name ?? "them"}: “${r.text}”`, undoable: false, afterYes: true, verified: true, proof: { label: "View sent", url: item.url ?? item.app } })
        })
        return this.emit({ type: "feed", id: message.id, items: this.feedItems(), sent, failed }, 600)
      }
      case "feed.act": {
        const item = d.feed.find((f) => f.id === message.item)
        if (message.action === "done" || message.action === "snooze") this.hidden.add(message.item)
        if (item?.from && message.action === "mute") this.muted.push({ app: item.app, id: item.from.id ?? item.from.name, name: item.from.name })
        if (message.action === "teach") {
          const listed = item ?? this.mailRows().find((row) => row.id === message.item)
          const before = this.taughtSenders()
          const said = this.taught.find((one) => one.item === message.item)
          const needs = message.needs === null ? said?.was : message.needs
          this.taught = this.taught.filter((one) => one.item !== message.item)
          if (listed && typeof needs === "boolean") this.taught.push({ item: listed.id, was: message.needs === null ? undefined : said?.needs, box: listed.id.split(":", 2).join(":"), app: listed.app, id: listed.from?.id ?? listed.from?.name ?? "", name: listed.from?.name ?? "", needs })
          const taught = message.needs === null ? undefined : this.taughtSenders().find((one) => !before.some(({ id, needs }) => id === one.id && needs === one.needs))
          return this.emit({ type: "feed", id: message.id, items: this.feedItems(), ...(this.mode === "live" && !this.mailScene ? { mail: this.mailRows() } : {}), ...(taught ? { taught } : {}) }, 220)
        }
        if (item && message.action === "reply") {
          const draft = item.app === "slack" ? "Looking now, I'll have notes on the permissions step before 4." : item.id === "gmail:18f2a" ? "3 pm Friday works. See you in the big room." : "Thanks Dana, I'll sign it this weekend."
          const confirm: Confirm = { id: `c-${item.id}`, prompt: `Reply to ${item.from?.name ?? "them"}: “${draft}”`, app: item.app === "slack" ? "Slack" : "Gmail", kind: "send", expires_at: clock() + 5 * MIN }
          d.confirms.push(confirm)
          this.emit({ type: "confirm", ...confirm }, 1100)
        }
        if (item && message.action === "rsvp" && message.shown) {
          this.hidden.add(item.id)
          this.addActivity({ id: `a-${item.id}`, at: clock(), app: "googlecalendar", text: `Accepted "${item.title}"`, undoable: false, verified: true })
          return this.emit({ type: "feed", id: message.id, accepted: item.id }, 220)
        } else if (item && message.action === "rsvp") {
          const confirm: Confirm = { id: `c-${item.id}`, prompt: `Tell ${item.from?.name ?? "them"} you'll attend “Quarterly planning”?`, app: "Google Calendar", kind: "send", expires_at: clock() + 5 * MIN }
          d.confirms.push(confirm)
          this.emit({ type: "confirm", ...confirm }, 500)
        }
        return this.emit({ type: "feed", id: message.id, items: this.feedItems() }, 220)
      }
    }
  }

  protected handleSchedule(message: Outbound) {
    const d = this.data
    switch (message.type) {
      case "tasks.get":
        if (this.failTaskRead) {
          this.failTaskRead = false
          return this.emit({ type: "error", id: message.id, error: "Couldn't load tasks." }, 420)
        }
        return this.emit({ type: "tasks", id: message.id, lists: d.lists, tasks: d.tasks }, 420)
      case "tasks.create": {
        if (message.dedupe) return this.cardTask(message.id, message.task)
        const task: Task = { ...message.task, id: `task-${clock()}` }
        d.tasks = [...d.tasks, task]
        const list = d.lists.find((l) => l.id === task.list)
        this.addActivity({ id: `a-${task.id}`, at: clock(), app: list?.source === "mac" ? "Reminders" : "Remy", text: `Added “${task.title}” to ${list?.name ?? "your tasks"}`, undoable: false, verified: true })
        return this.emit({ type: "tasks", id: message.id, lists: d.lists, tasks: d.tasks }, 260)
      }
      case "tasks.update":
        d.tasks = d.tasks.map((t) => {
          const { id, due, due_all_day } = message.task
          return t.id !== id || due === undefined ? t : { ...t, due: due ?? undefined, due_all_day: due === null ? undefined : due_all_day }
        })
        return this.emit({ type: "tasks", id: message.id, lists: d.lists, tasks: d.tasks }, 200)
      case "tasks.complete":
        d.tasks = d.tasks.map((t) => (t.id === message.task ? { ...t, done: message.done } : t))
        return this.emit({ type: "tasks", id: message.id, lists: d.lists, tasks: d.tasks }, 200)
      case "calendar.get":
        if (message.year) {
          const { from, to } = message, inside = d.events.filter((e) => e.end > from && e.start < to)
          const marks = Object.fromEntries(d.calendars.map((c) => [c.id, inside.filter((e) => e.calendar === c.id).map((e): Mark => [e.start, e.end, e.all_day ? 1 : 0])]))
          return this.emit({ type: "calendar", id: message.id, from, to, calendars: d.calendars, events: [], marks, incomplete: [] }, 320)
        }
        this.calRange = { from: message.from, to: message.to }
        return this.emitCalendar(message.id, 320, message.check_today)
      case "calendar.show":
        d.calendars = d.calendars.map((c) => (c.id === message.calendar ? { ...c, shown: message.shown } : c))
        return this.emitCalendar(message.id, 80)
      case "calendar.create": {
        if (message.dedupe) return this.cardEvent(message.id, message.event, message.recheck)
        const event: CalEvent = { ...message.event, id: `${message.event.calendar.startsWith("mac:") ? "mac:" : ""}ev-${clock()}` }
        d.events = [...d.events, event]
        this.addActivity({ id: `a-${event.id}`, at: clock(), app: d.calendars.find((c) => c.id === event.calendar)?.source === "mac" ? "Calendar" : "Remy", text: `Added “${event.title}” to your calendar`, undoable: false, verified: true })
        return this.emitCalendar(message.id)
      }
      case "calendar.update":
        if (!d.calendars.find((c) => c.id === message.event.calendar)?.writable) return this.emit({ type: "error", id: message.id, error: "That calendar is read-only." }, 200)
        d.events = d.events.map((e) => {
          const { id, place, link, notes, ...event } = message.event
          if (e.id !== id) return e
          const mac = e.calendar.startsWith("mac:")
          return { ...e, ...event, place: mac && place === undefined ? e.place : place || undefined, link: mac && link === undefined ? e.link : link || undefined, notes: mac && notes === undefined ? e.notes : notes || undefined }
        })
        return this.emitCalendar(message.id)
      case "calendar.delete": {
        const target = message.event
        const event = d.events.find((e) => typeof target === "string"
          ? e.id === target
          : e.id === target.id && e.calendar === target.calendar)
        if (!event) return this.emit({ type: "error", id: message.id, error: "That event is gone." }, 200)
        const calendar = d.calendars.find((c) => c.id === event.calendar)
        if (!calendar?.writable) return this.emit({ type: "error", id: message.id, error: "That calendar is read-only." }, 200)
        if ((typeof target === "string") !== (calendar.source === "mac")) {
          return this.emit({ type: "error", id: message.id, error: "That event isn't on that calendar." }, 200)
        }
        if (typeof target === "string") {
          d.events = d.events.filter((e) => e.id !== target || e.calendar !== event.calendar)
          this.emit({ type: "ok", id: message.id }, 120)
          return this.emitCalendar()
        } else if (message.seen) {
          d.events = d.events.filter((e) => e !== event)
          return this.emitCalendar(message.id, 260, false, true)
        } else {
          if (this.calendarDelete) this.clearConfirm(this.calendarDelete.confirm, "expired")
          const app = calendar.source === "googlecalendar" ? "Google Calendar" : calendar.source === "outlook" ? "Outlook" : "Remy"
          const start = new Date(event.start).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" })
          const confirm: Confirm = { id: `delete-event-${message.id}`, app, kind: "delete", prompt: `${app}: delete “${event.title}” on ${start}?`, expires_at: clock() + 300_000 }
          this.calendarDelete = { confirm: confirm.id, event: { id: event.id, calendar: event.calendar } }
          d.confirms = [...d.confirms, confirm]
          this.emit({ type: "confirm", ...confirm }, 120)
          this.later(() => this.clearConfirm(confirm.id, "expired"), 300_000)
        }
        return this.emitCalendar(message.id)
      }
      case "calendar.find": {
        const calendar = d.calendars.find((c) => c.source === "googlecalendar")
        const [key] = active(d.apps.find((a) => a.slug === "googlecalendar"))
        const words = message.query.toLowerCase().split(/\s+/)
        const events = !calendar || key === undefined ? [] : [...d.events.filter((e) => e.calendar === calendar.id), ...farEvents(clock(), calendar.id)]
          .filter((e) => words.every((word) => [e.title, e.place, ...(e.attendees ?? []).filter((p) => !p.you).map((p) => p.name)].join("\n").toLowerCase().includes(word)))
          .map((e) => ({ ...e, calendar_name: calendar.name, color: calendar.color, connection_key: key }))
        return this.emit({ type: "calendar.found", id: message.id, events }, 600)
      }
      case "event.rsvp": {
        d.events = d.events.map((e) => (e.id === message.event ? { ...e, attendees: e.attendees?.map((p) => (p.you ? { ...p, status: message.answer } : p)) } : e))
        this.emit({ type: "calendar", from: 0, to: 8.64e15, calendars: d.calendars, events: d.events }, 200)
        return this.emit({ type: "ok", id: message.id }, 200)
      }
      case "reminder.complete":
        d.agenda = d.agenda.filter((a) => a.id !== message.reminder)
        this.emit({ type: "agenda", items: d.agenda }, 200)
        return this.addActivity({ id: `a-${message.reminder}-${clock()}`, at: clock(), app: "Reminders", text: "Completed a reminder", undoable: false })
    }
  }

  protected handleRun(message: Outbound) {
    const d = this.data
    switch (message.type) {
      case "run.review": {
        const run = d.runs.find((r) => r.id === message.run)
        const undone = message.keep ? [] : (run?.changes ?? []).flatMap((c) => c.activity && (message.activity === undefined || c.activity === message.activity) ? [c.activity] : [])
        d.activity = d.activity.map((a) => undone.includes(a.id) ? { ...a, undone: true } : a)
        if (!message.keep && !undone.length) return this.emit({ type: "error", id: message.id, error: "Remy can't undo that yet." }, 160)
        this.updateRun(message.run, { changes: message.activity === undefined ? [] : (run?.changes ?? []).filter((c) => c.activity !== message.activity) })
        this.emit({ type: "activity", items: d.activity }, 200)
        if (message.receipt && !message.keep) return this.emit({ type: "run.reviewed", id: message.id, run: message.run, undone, remaining: [], retryable: false }, 160)
        return this.emit({ type: "ok", id: message.id }, 160)
      }
      case "confirm.answer": {
        const confirm = d.confirms.find((c) => c.id === message.id)
        const event = this.calendarDelete?.confirm === message.id ? this.calendarDelete.event : undefined
        if (event && (!confirm || confirm.expires_at <= clock())) return this.clearConfirm(message.id, "expired")
        this.clearConfirm(message.id, message.yes ? "yes" : "no")
        if (message.id.startsWith("mail-preview-")) return
        if (message.id.startsWith("cleanup-")) return this.cleanupAnswered(message.id, message.yes)
        if (event) {
          if (message.yes) {
            d.events = d.events.filter((e) => e.id !== event.id || e.calendar !== event.calendar)
            this.emitCalendar()
          }
          return
        }
        if (confirm && message.yes && confirm.id.startsWith("c-") && confirm.id.includes(":")) {
          const item = confirm.id.slice(2)
          this.hidden.add(item)
          this.emit({ type: "feed", items: this.feedItems() }, 300)
          this.addActivity({ id: `a-${message.id}`, at: clock(), app: confirm.app ?? "Remy", text: confirm.prompt.replace(/^Reply to /, "Replied to ").replace(/:.*$/, ""), undoable: false, afterYes: true })
          return
        }
        if (confirm && message.yes) {
          this.addActivity({ id: `a-${message.id}`, at: clock(), app: confirm.app ?? "Remy", text: "Sent the reply to Alex Chen", undoable: false, afterYes: true })
          this.emit({ type: "turn", turn: { id: "r-alex:remy", conversation: "c-live", at: clock(), who: "remy", text: "Sent. Alex has your reply.", actions: [{ tool: "mail.send", app: "Mail", summary: "Sent to Alex Chen" }] } }, 900)
        }
        return
      }
      case "stop": {
        const ids = message.run ? [message.run] : d.runs.filter((r) => r.state === "running" || r.state === "waiting").map((r) => r.id)
        ids.forEach((id) => this.updateRun(id, { state: "stopped", step: "Stopped" }))
        if (ids.includes("run-alex")) this.clearConfirm("c-alex", "no")
        return this.emit({ type: "ok", id: message.id }, 120)
      }
      case "activity.undo": {
        const undone = message.activities.filter((a) => this.cardMade.has(a))
        for (const a of undone) {
          const made = this.cardMade.get(a)!
          d.events = d.events.filter((e) => e.id !== made)
          d.tasks = d.tasks.filter((t) => t.id !== made)
          this.cardMade.delete(a)
        }
        this.emit({ type: "undone", id: message.id, undone, failed: message.activities.filter((a) => !undone.includes(a)) }, 260)
        this.emitCalendar()
        return this.emit({ type: "tasks", lists: d.lists, tasks: d.tasks }, 0)
      }
      case "undo": {
        const asked = message.activities ?? (message.activity ? [message.activity] : [])
        const undone = asked.filter((a) => a.startsWith("a-mac:") && this.cardMade.has(a))
        for (const a of undone) {
          const made = this.cardMade.get(a)!
          d.events = d.events.filter((e) => e.id !== made)
          d.tasks = d.tasks.filter((t) => t.id !== made)
          this.cardMade.delete(a)
        }
        if (undone.length) {
          this.emitCalendar(undefined, 0)
          this.emit({ type: "tasks", lists: d.lists, tasks: d.tasks }, 0)
        }
        if (message.activities) return this.emit({ type: "undone", id: message.id, undone, failed: asked.filter((a) => !undone.includes(a)) }, 260)
        return this.emit(undone.length ? { type: "ok", id: message.id } : { type: "error", id: message.id, error: "Remy can't undo that yet." }, 280)
      }
      case "voice.start":
        return this.heyRemy()
      case "voice.stop":
        return this.emit({ type: "voice", state: "standby" }, 0)
      case "request":
        if (message.receipt && message.via === "typed") this.emit({ type: "ok", id: message.id }, 100)
        return this.answer(message.id, message.text, "typed")
    }
  }

  private clearConfirm(id: string, outcome: "yes" | "no" | "expired") {
    if (this.calendarDelete?.confirm === id) this.calendarDelete = undefined
    if (!this.data.confirms.some((c) => c.id === id)) return
    this.data.confirms = this.data.confirms.filter((c) => c.id !== id)
    this.emit({ type: "confirm.cleared", id, outcome }, 120)
    if (id === "c-alex") this.updateRun("run-alex", outcome === "yes" ? { state: "done", step: "Sent" } : { state: "stopped", step: outcome === "expired" ? "Expired" : "Not sent" })
  }

  private updateRun(id: string, patch: Partial<Run>) {
    const run = this.data.runs.find((r) => r.id === id)
    if (!run) return
    Object.assign(run, patch)
    this.emit({ type: "run", ...run }, 140)
  }

  private addActivity(item: ActivityItem) {
    this.data.activity = [item, ...this.data.activity]
    this.emit({ type: "activity", items: this.data.activity }, 300)
  }

  private tickDesk(step: number) {
    this.later(() => {
      const run = this.data.runs.find((r) => r.id === "run-desk")
      if (!run || run.state !== "running") return
      if (step + 1 >= deskSteps.length) return
      this.updateRun("run-desk", { step: deskSteps[step + 1], progress: Math.min(0.95, (run.progress ?? 0) + 0.18), stage: { n: step + 2, of: deskSteps.length }, frame: frames[Math.min(step + 1, frames.length - 1)] })
      this.tickDesk(step + 1)
    }, 7000)
  }

  finishRun() {
    const run = this.data.runs.find((r) => r.id === "run-desk")
    if (!run || run.state !== "running") return
    const activity = `a-desk-${clock()}`
    this.updateRun("run-desk", { state: "done", step: "Saved to Notes", progress: 1, stage: { n: deskSteps.length, of: deskSteps.length }, changes: [{ app: "Notes", text: "Created “Standing desks under $600” with 3 picks", activity }, { app: "Safari", text: "Opened 4 tabs: Wirecutter, Uplift, Fully, Flexispot" }] })
    this.addActivity({ id: activity, at: clock(), app: "Notes", text: "Saved “Standing desks under $600” with 3 picks", undoable: false })
    this.emit({ type: "turn", turn: { id: "r-305:remy:done", conversation: "c-live", at: clock(), who: "remy", text: "Your note is ready: the electric IKEA MITTZON ($499.99) and the hand-crank IKEA RELATERA ($169.99), with each one's page on ikea.com.", actions: [{ tool: "notes.create", app: "Notes", summary: "Created “Standing desks under $600”" }] } }, 500)
  }

  /** The Gmail cleanup a Home offer starts: the full scan's steps on a run card, then one plan with its biggest senders. */
  private cleanup(id: string) {
    const run: Run = { id: `run-cleanup-${id}`, title: "Clean up my Gmail inbox", label: "Inbox", slot: 3, app: "Gmail", device: "Remy", step: "Scanning your full Gmail inbox", state: "running", progress: 0.05, started_at: clock() }
    this.data.runs = [run, ...this.data.runs]
    this.emit({ type: "run", ...run }, 200)
    const steps: [number, string, number][] = [
      [1200, "Scanning your full inbox: 7,500 of 15,900", 0.3],
      [2600, "Found 13,820 promotions, social, updates and forum emails; checking which to keep", 0.6],
      [4200, "Found 12,935 emails to clear in 15,900; naming the biggest senders", 0.85],
    ]
    steps.forEach(([ms, step, progress]) => this.later(() => this.updateRun(run.id, { step, progress }), ms))
    this.later(() => {
      this.updateRun(run.id, { state: "waiting", step: "Waiting for your yes", progress: 0.9 })
      const confirm: Confirm = {
        id: `cleanup-${id}`, app: "Gmail", kind: "other", expires_at: clock() + 5 * MIN,
        prompt: "Your inbox has 15,900 emails, 14,764 unread. Of those, 9,395 are promotions, 2,112 are social notifications, 1,273 are updates older than a month and 155 are forum emails. The biggest senders are Facebook (1,152), Hulu (969) and Chase (778). Mail from real people (41), starred and important mail (585) and the rest of Primary stay put. Archive those 12,935 and mark them read?",
        breakdown: [{ label: "Facebook", count: 1152 }, { label: "Hulu", count: 969 }, { label: "Chase", count: 778 }, { label: "DoorDash", count: 702 }, { label: "LinkedIn", count: 655 }],
      }
      this.data.confirms.push(confirm)
      this.emit({ type: "confirm", ...confirm }, 100)
      this.emit({ type: "turn", turn: { id: `${id}:remy`, conversation: "c-live", at: clock(), who: "remy", text: confirm.prompt } }, 100)
      this.emit({ type: "voice", state: "standby" }, 120)
    }, 5200)
  }

  /** His yes archives the plan's emails, with an Undo on the run card and in Activity; a no leaves everything. */
  private cleanupAnswered(confirm: string, yes: boolean) {
    const run = `run-${confirm}`
    if (!yes) return this.updateRun(run, { state: "stopped", step: "Nothing archived" })
    const activity = `a-${confirm}`
    const text = "Archived and marked read 12,935 emails"
    this.updateRun(run, { state: "done", step: "Archived 12,935 emails", progress: 1, changes: [{ app: "gmail", text, activity }] })
    this.addActivity({ id: activity, at: clock(), app: "gmail", text, undoable: true, run, afterYes: true })
  }

  /** The preview's "Meeting soon": the design review moves to 9 minutes from now. */
  meetingSoon() {
    this.data.events = this.data.events.map((e) => (e.id === "design-review" ? { ...e, start: clock() + 9 * MIN, end: clock() + 54 * MIN } : e))
    this.emitCalendar(undefined, 80)
  }

  /** Four more runs at once, so Working on shows six with their cursor colours. */
  manyRuns() {
    const more = ([
      { id: "run-flights", title: "Find flights to Austin for Lena's wedding", label: "Flights", slot: 2, app: "Safari", device: "MacBook Pro", step: "Comparing United and Southwest", state: "running", started_at: clock() - 3 * MIN },
      { id: "run-tidy", title: "Tidy the Downloads folder", label: "Tidy", slot: 3, app: "Finder", device: "MacBook Pro", step: "Sorting 212 files by type", state: "running", started_at: clock() - 2 * MIN },
      { id: "run-photos", title: "Pick 20 photos from the cabin trip", label: "Photos", slot: 4, app: "Photos", device: "MacBook Pro", step: "Skipping blurry and duplicate shots", state: "running", started_at: clock() - MIN },
      { id: "run-notes", title: "Turn the design review notes into tasks", label: "Notes", slot: 5, app: "Notes", device: "MacBook Pro", step: "Reading the meeting notes", state: "running", started_at: clock() },
    ] as Run[]).filter((r) => !this.data.runs.some((x) => x.id === r.id))
    this.data.runs.push(...more)
    more.forEach((run, i) => this.emit({ type: "run", ...run }, 120 * (i + 1)))
  }

  newConfirm() {
    const confirm: Confirm = { id: `c-${clock()}`, prompt: "Delete 14 promotional emails from Gap and Old Navy?", app: "Mail", kind: "delete", expires_at: clock() + 5 * MIN }
    this.data.confirms.push(confirm)
    this.emit({ type: "confirm", ...confirm }, 100)
  }

  heyRemy() {
    if (this.mode === "offline") return
    const phrase = "Remind me to call Mom at six"
    const words = phrase.split(" ")
    const start = clock()
    this.emit({ type: "voice", state: "listening", level: 0.2, partial: "" }, 0)
    for (let i = 1; i <= 26; i++) {
      const partial = words.slice(0, Math.min(words.length, Math.floor(i / 3.2))).join(" ")
      this.emit({ type: "voice", state: "listening", level: 0.25 + Math.abs(Math.sin(i * 1.7)) * 0.65, partial }, i * 95)
    }
    this.emit({ type: "voice", state: "listening", level: 0.1, partial: phrase }, 2600)
    const id = `r-${start.toString(36)}`
    this.later(() => this.answer(id, phrase, "voice"), 2900)
  }

  protected answer(id: string, text: string, via: "voice" | "typed") {
    const now = clock()
    this.emit({ type: "turn", turn: { id, conversation: "c-live", at: now, who: "you", via, text } }, 60)
    this.emit({ type: "voice", state: "thinking" }, 80)
    const lower = text.toLowerCase()
    let reply: Turn = { id: `${id}:remy`, conversation: "c-live", at: now + 1500, who: "remy", text: `I looked into “${text}”. Nothing on your Mac needs to change, so here's the short answer: you're clear until the design review in a few minutes.` }
    if (/clean up my gmail/.test(lower)) return this.cleanup(id)
    if (lower.includes("remind")) {
      reply = { ...reply, text: "Done. I'll remind you to call Mom at 6:00 PM.", actions: [{ tool: "reminders.add", app: "Reminders", summary: "Added “Call Mom” for 6:00 PM" }] }
      this.later(() => this.addActivity({ id: `a-${id}`, at: clock(), app: "Reminders", text: "Added “Call Mom” for 6:00 PM", undoable: false }), 1500)
    } else if (lower.includes("play") || lower.includes("music")) {
      reply = { ...reply, text: "Playing Focus on Spotify.", actions: [{ tool: "spotify.play", app: "Spotify", summary: "Played Focus" }] }
    } else if (lower.includes("brief me")) {
      reply = { ...reply, text: "Design review in a few minutes, lunch with Jordan, then dinner with Maya at Nopa. Priya needs the onboarding copy reviewed before 4, and rain starts mid-afternoon." }
    } else if (lower.includes("attention in my inbox")) {
      reply = { ...reply, text: this.mailScene
        ? this.data.suggestions.slice(0, 3).map((s) => s.detail ?? s.title).join("\n") || "Nothing needs your attention."
        : "Alex is waiting to hear if 3 pm Friday works. Dana needs the lease renewal signed by Monday." }
    } else if (lower.includes("draft replies")) {
      reply = { ...reply, text: "Drafting replies now. Each one waits for your yes under Needs you." }
    } else if (lower.includes("tidy")) {
      reply = { ...reply, text: "Done. Safari is on the left, Notes on the right, and everything else is minimized.", actions: [{ tool: "window.tile", app: "Safari", summary: "Tidied 6 windows" }] }
    } else if (lower.includes("plan tomorrow")) {
      reply = { ...reply, text: "Tomorrow: standup at 9:30, quarterly planning at 11, lunch with Jordan at 1. I'd block 2 to 4 for the Home window. Want me to?" }
    } else if (lower.includes("prep me")) {
      reply = { ...reply, text: "The design review covers the Home window. Alex replied about Friday, and Priya left comments on onboarding. I put the agenda in Notes." }
    } else if (lower.includes("weather")) {
      reply = { ...reply, text: "62° and clear in San Francisco, dropping to 51° tonight. No umbrella needed for dinner." }
    }
    this.emit({ type: "turn", turn: reply }, 1500)
    this.emit({ type: "voice", state: via === "voice" ? "speaking" : "standby" }, 1520)
    if (via === "voice") this.emit({ type: "voice", state: "standby" }, 3600)
  }
}
