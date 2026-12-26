import { clock } from "../lib/clock"
import { brainWeather } from "./mock-weather"
import { MIN, seed } from "./mock-seed"
import { MockSession } from "./mock-session"
import type { Bridge, DeviceState, Outbound, Suggestion, Tv, TvPairState } from "./types"

export type { MockMode } from "./mock-seed"
/** The connection scan the preview plays after Gmail connects. */
export const scanScenes = [["running", "Looking, then finds 3"], ["found", "Found offers"], ["nothing", "Found nothing"], ["partial", "Partial, can retry"], ["failed", "Failed, can retry"]] as const

/** Fixture drive times by place, in minutes, standing in for the Mac's Apple Maps ETA. */
const drives: Record<string, number> = { "450 Sutter St": 22, "Souvla": 12, "Mission Cliffs": 20, "Nopa": 18, "Zazie": 15, "CVS": 9, "Room 4B": 25 }

const mockTvs: Tv[] = [
  { name: "Living Room TV", host: "192.168.1.246", brand: "fire_tv" },
  { name: "Bedroom Fire TV", host: "192.168.1.154", brand: "fire_tv" },
  { name: "Den Roku", host: "192.168.1.60", brand: "roku" },
  { name: "Bedroom Google TV", host: "192.168.1.80", brand: "google_tv" },
]

const tracks = ["Deep Focus", "Brain Food", "Peaceful Piano", "Lo-Fi Beats"]

export class MockBrain extends MockSession implements Bridge<Promise<void>> {
  private pendingBoot: Outbound[] = []
  private parked = new Map<string, Suggestion>()
  private used = 0
  private tvRun = 0

  async send(message: Outbound) {
    if (this.mode === "loading") {
      this.pendingBoot.push(message)
      return
    }
    const writes = ["device.control", "reminder.complete", "feed.act", "apps.connect", "apps.disconnect", "history.delete", "request", "memory.update", "memory.forget", "memory.learning", "confirm.answer", "stop", "undo", "permission.request", "suggestion.act", "voice.start", "feed.send", "place.set", "quick.pin", "quick.remove", "pause", "suggestions.settings", "calendar.create", "calendar.update", "calendar.delete", "feed.unmute", "tasks.create", "tasks.update", "tasks.complete", "tv.settings", "tv.forget", "feedback.send", "settings.set", "update.check", "logs.export", "account.sign_out", "remy.remove"]
    if ((message.type === "apps.remove" || writes.includes(message.type)) && (this.failWrites || this.mode === "offline")) {
      const text = this.mode === "offline" ? "Can't reach Remy's servers. It retries on its own; try again once it's back." : "Couldn't do that: Remy's servers didn't answer in time. Try again in a minute."
      return this.emit({ type: "error", id: message.id, error: text }, 420)
    }
    switch (message.type.split(".", 1)[0]) {
      case "feed": return this.handleFeed(message)
      case "history":
      case "memory": return this.handleHistory(message)
      case "device":
      case "devices":
      case "tv": return this.handleDevices(message)
      case "suggestion":
      case "suggestions":
      case "catchup": return this.handleSuggestions(message)
      case "task": return this.handleTaskHelp(message)
      case "tasks":
      case "event":
      case "calendar":
      case "reminder": return this.handleSchedule(message)
      case "hello":
      case "reconnect":
      case "scan":
      case "pause":
      case "usage": return this.handleConnection(message)
      case "run":
      case "confirm":
      case "stop":
      case "activity":
      case "undo":
      case "voice":
      case "request": return this.handleRun(message)
      case "apps": break
      default: return this.handleSettings(message)
    }
    const d = this.data
    switch (message.type) {
      case "apps.list":
        if (this.mode === "offline") return this.emit({ type: "error", id: message.id, error: "Connected apps are unavailable while Remy is offline." }, 400)
        return this.later(() => this.emit({ type: "apps", id: message.id, apps: d.apps }, 0), 300)
      case "apps.catalog": {
        const { apps: all, names } = await loadCatalog()
        const q = message.query?.toLowerCase() ?? ""
        const status = new Map(d.apps.map((a) => [a.slug, a.status]))
        const pool = all.filter((a) => (!message.ready || a.a !== "unavailable") && (!q || a.n.toLowerCase().includes(q) || a.s.includes(q)))
        const counts = new Map<string, number>()
        pool.forEach((a) => a.c.forEach((c) => counts.set(c, (counts.get(c) ?? 0) + 1)))
        const rank = (a: Raw) => (status.has(a.s) ? 0 : 2) + (q && a.n.toLowerCase().startsWith(q) ? 0 : 1)
        const list = pool.filter((a) => !message.category || a.c.includes(message.category)).map((a, i) => ({ a, i })).sort((x, y) => rank(x.a) - rank(y.a) || x.i - y.i).map(({ a }) => a)
        const start = Number(message.cursor ?? 0)
        const limit = Math.min(message.limit ?? 60, 200)
        const page = list.slice(start, start + limit).map((a) => ({ slug: a.s, name: a.n, logo: a.l ?? `https://logos.composio.dev/api/${a.s}`, description: a.d, categories: a.c, auth: a.a, status: status.get(a.s) }))
        const categories = message.cursor ? undefined : [...counts].sort((x, y) => y[1] - x[1]).map(([id, count]) => ({ id, name: (names[id] ?? id).replace(/\b(crm|ai|hr|seo|sms)\b/g, (w) => w.toUpperCase()).replace(/^./, (c) => c.toUpperCase()), count })).filter((c) => c.id !== "model-context-protocol")
        return this.emit({ type: "apps.catalog", id: message.id, apps: page, total: list.length, next: start + limit < list.length ? String(start + limit) : undefined, categories }, start ? 260 : 380)
      }
      case "apps.connect": {
        const known = (await loadCatalog()).apps.find((a) => a.s === message.slug)
        if (known?.a === "unavailable") return this.emit({ type: "apps.connect", id: message.id, error: "no_managed_auth", name: known.n }, 400)
        const key = crypto.randomUUID().replaceAll("-", "").repeat(2)
        this.emit({ type: "apps.connect", id: message.id, url: `https://example.test/sign-in/${message.slug}`, connection_key: key }, 350)
        this.later(() => {
          const app = { slug: message.slug, name: known?.n ?? message.slug, logo: `https://logos.composio.dev/api/${message.slug}`, status: "connected" as const, accounts: [{ key, account: "Studio", status: "connected" as const }] }
          d.apps = [...d.apps.filter((a) => a.slug !== message.slug), app]
          if (app.slug === "googlecalendar") {
            d.calendars.push({ id: key, connection_key: key, name: "Studio", source: app.slug, color: "#507EEC", writable: true, shown: true })
            d.events.push({ calendar: key, id: "review", title: "Studio review", start: clock() + 30 * MIN, end: clock() + 60 * MIN })
          }
          this.emit({ type: "apps", apps: d.apps }, 0)
          if (message.slug === "gmail" && !d.feed.length) {
            d.feed = seed(clock()).feed.filter((f) => f.app === "gmail").map(f => ({ ...f, connection_key: key }))
            this.emit({ type: "feed", items: d.feed }, 600)
          }
        }, 2200)
        return
      }
      case "apps.remove": {
        const { slug, key } = message
        d.apps = d.apps.flatMap(a => {
          if (a.slug !== slug || !a.accounts) return [a]
          const accounts = a.accounts.filter(account => account.key !== key)
          return accounts.length ? [{ ...a, accounts }] : []
        })
        d.feed = d.feed.filter(f => f.connection_key !== key)
        d.calendars = d.calendars.filter(c => c.connection_key !== key)
        d.events = d.events.filter(e => e.calendar !== key)
        return this.emit({ type: "apps", id: message.id, apps: d.apps, removed: { slug, key } }, 400)
      }
    }
  }

  flushLoading() {
    this.mode = "live"
    const queued = this.pendingBoot
    this.pendingBoot = []
    queued.forEach((message) => void this.send(message))
  }

  private tvConnected(run: number, id: string, tv: Tv, delay: number) {
    this.later(() => {
      if (run !== this.tvRun) return
      this.emit({ type: "tv.pairing", id, host: tv.host, state: "connected", brand: tv.brand }, 0)
      this.data.settings = { ...this.data.settings, tv: { on: true, tv, revision: `paired-${run}` } }
      this.emit({ type: "settings", settings: this.data.settings }, 0)
    }, delay)
  }

  private handleDevices(message: Outbound) {
    const d = this.data
    switch (message.type) {
      case "devices.list":
        if (this.failDeviceList) {
          this.failDeviceList = false
          return this.emit({ type: "error", id: message.id, error: "unavailable" }, 200)
        }
        if (this.mode === "offline") return this.emit({ type: "error", id: message.id, error: "Remy can't reach its home to check your devices." }, 400)
        return this.emit({ type: "devices", id: message.id, devices: this.devices }, 200)
      case "device.control": {
        const cur = this.states[message.device_id] ?? { device_id: message.device_id }
        const a = message.action
        const next: DeviceState = { ...cur, volume: cur.volume && { ...cur.volume } }
        const max = cur.volume?.max ?? 100
        if ((a === "play" || a === "pause") && cur.playing) next.playing = { ...cur.playing, paused: a === "pause" }
        if ((a === "next" || a === "previous") && cur.playing) next.playing = { ...cur.playing, title: tracks[(tracks.indexOf(cur.playing.title) + (a === "next" ? 1 : tracks.length - 1)) % tracks.length] ?? cur.playing.title, paused: false }
        if (next.volume && a === "volume") next.volume = { ...next.volume, level: Math.max(0, Math.min(max, message.level ?? 0)), muted: false }
        if (next.volume && (a === "volume_up" || a === "volume_down")) next.volume = { ...next.volume, level: Math.max(0, Math.min(max, (cur.volume?.level ?? 0) + (a === "volume_up" ? 1 : -1))), muted: false }
        if (next.volume && (a === "mute" || a === "unmute" || a === "mute_toggle")) next.volume = { ...next.volume, muted: a === "mute_toggle" ? !cur.volume?.muted : a === "mute" }
        if (a === "power") next.power = !(cur.power ?? true)
        this.states = { ...this.states, [message.device_id]: next }
        this.emit({ type: "ok", id: message.id }, 140)
        return this.emit({ type: "device.state", states: [next] }, 140)
      }
      case "devices.link":
        if (this.mode === "offline") return this.emit({ type: "devices.link", id: message.id, error: "unavailable" }, 300)
        this.emit({ type: "devices.link", id: message.id, code: "K7Q2XP", url: "https://brain.remy.example/link/K7Q2XP", app_url: "remy://link?code=K7Q2XP", expires_at: clock() + 10 * MIN }, 320)
        if (!this.devices.some((d) => d.kind === "ios")) {
          this.later(() => {
            this.devices = [...this.devices, { id: "phone", kind: "ios", name: "Karanvir's iPhone", online: true, linked_at: clock() }]
            this.emit({ type: "devices", devices: this.devices }, 0)
          }, 6000)
        }
        return
      case "device.remove":
        this.devices = this.devices.filter((d) => d.id !== message.device)
        return this.emit({ type: "devices", id: message.id, devices: this.devices }, 220)
      case "tv.settings":
        d.settings = { ...d.settings, tv: { ...d.settings.tv, on: message.on } }
        this.emit({ type: "settings", settings: d.settings }, 120)
        return this.emit({ type: "ok", id: message.id }, 120)
      case "tv.forget":
        if (message.revision !== d.settings.tv?.revision) return this.emit({ type: "error", id: message.id, error: "The paired TV changed. Check it before trying again." }, 160)
        d.settings = { ...d.settings, tv: { on: d.settings.tv?.on ?? false } }
        this.emit({ type: "settings", settings: d.settings }, 160)
        return this.emit({ type: "ok", id: message.id }, 160)
      case "tv.scan": {
        const run = ++this.tvRun
        const tvs = mockTvs.slice(0, Number(new URLSearchParams(globalThis.location?.search).get("tvs") ?? mockTvs.length))
        const found = (n: number, done: boolean, delay: number) => this.later(() => {
          if (run !== this.tvRun) return
          this.emit({ type: "tv.found", id: message.id, tvs: tvs.slice(0, n), done }, 0)
          if (done && tvs.length === 1) void this.send({ type: "tv.pair", host: tvs[0].host, id: message.id })
        }, delay)
        tvs.forEach((_, i) => found(i + 1, false, 300 * (i + 1)))
        return found(tvs.length, true, 1500)
      }
      case "tv.pair": {
        const { host } = message
        const run = ++this.tvRun
        const tv = mockTvs.find((t) => t.host === host)
        const step = (state: TvPairState, delay: number, extra?: { message?: string; length?: number }) => this.later(() => run === this.tvRun && this.emit({ type: "tv.pairing", id: message.id, host, state, brand: tv?.brand, ...extra }, 0), delay)
        step("connecting", 60)
        if (!tv) return step("failed", 1400, { message: `Nothing answers at ${host}.` })
        if (tv.brand === "google_tv") return step("needs_code", 1000, { length: 6 })
        const allowAt = tv.brand === "roku" ? 0 : host === "192.168.1.154" ? 1300 + 6000 : 1100
        if (host === "192.168.1.154") step("needs_debugging", 1300)
        if (allowAt) step("waiting_for_allow", allowAt)
        return this.tvConnected(run, message.id, tv, allowAt ? allowAt + 3000 : 900)
      }
      case "tv.code": {
        const run = ++this.tvRun
        const tv = mockTvs.find((t) => t.host === message.host)
        if (!tv) return
        if (message.code.length !== 6) return this.later(() => run === this.tvRun && this.emit({ type: "tv.pairing", id: message.id, host: tv.host, state: "needs_code", brand: tv.brand, length: 6, message: "That code didn't work." }, 0), 700)
        return this.tvConnected(run, message.id, tv, 1200)
      }
      case "tv.cancel":
        this.tvRun++
        return
    }
  }

  private handleSuggestions(message: Outbound) {
    const d = this.data
    switch (message.type) {
      case "suggestions.get":
        if (this.mode === "offline") return
        this.used = d.suggestions.filter((s) => s.kind !== "brief").length
        return this.emit({ type: "suggestions", id: message.id, suggestions: d.suggestions, used: this.used }, 900)
      case "suggestion.act": {
        const s = d.suggestions.find((x) => x.id === message.suggestion)
        if (message.action === "accept" && s?.mail_actions) {
          const offered = s.mail_actions.find(({ kind }) => kind === message.mail_action)
          if (!offered) return this.emit({ type: "error", id: message.id, error: "That action isn’t offered." })
          if (offered.kind === "travel_profile" && this.travelProfileAsked) {
            return this.emit({ type: "suggestions", id: message.id, suggestions: d.suggestions, used: this.used }, 160)
          }
          if (offered.kind === "travel_profile") this.travelProfileAsked = true
          const at = clock()
          this.emit({ type: "turn", turn: { id: message.id, conversation: "c-live", at, who: "you", via: "typed", text: offered.label } }, 60)
          if (offered.kind === "calendar" || offered.kind === "reminder" || offered.kind === "check_in_reminder") {
            const text = offered.kind === "check_in_reminder" ? "Done. I’ll remind you when online check-in opens Dec 10 at 9:10 am Pacific."
              : offered.kind === "reminder" ? "Done. I added a reminder for the internet bill, due Dec 17."
              : s.id === "mail-preview-invite" ? "Added the winter studio open house to your calendar, Dec 12, 5–7 pm."
              : "Added both flights to your calendar: Dec 11 outbound and Dec 14 return."
            this.emit({ type: "turn", turn: { id: `${message.id}:remy`, conversation: "c-live", at: at + 420, who: "remy", text } }, 420)
            const left = s.mail_actions.filter(({ kind }) => kind !== offered.kind)
            d.suggestions = left.length ? d.suggestions.map((x) => x.id === s.id ? { ...x, mail_actions: left } : x) : d.suggestions.filter((x) => x.id !== s.id)
          } else {
            const text = {
              rsvp: "Would you like to accept, decline, or say maybe to the winter studio open house?",
              tracking: "Parcel reference: EXAMPLE-814. Expected arrival: Dec 4 by 8 pm.",
              availability: "You have 30 minutes free Monday at 2 pm or Thursday at 10:30 am Pacific.",
              draft_reply: "Draft preview: Hi Avery, does Thursday at 10:30 am Pacific work for a 30-minute cover review?",
              travel_profile: "Which country issued the passport you’ll travel on? Just the country.",
            }[offered.kind]
            this.emit({ type: "turn", turn: { id: `${message.id}:remy`, conversation: "c-live", at: at + 420, who: "remy", text } }, 420)
          }
          return this.emit({ type: "suggestions", id: message.id, suggestions: d.suggestions, used: this.used }, 160)
        }
        d.suggestions = d.suggestions.filter((x) => x.id !== message.suggestion)
        if (s && message.action === "accept" && s.offer) this.answer(message.id, s.offer.request, "typed")
        if (s?.rule && message.action === "never") d.proactive = { ...d.proactive, muted: [...d.proactive.muted, s.rule] }
        return this.emit({ type: "suggestions", id: message.id, suggestions: d.suggestions, used: this.used }, 160)
      }
      case "suggestion.feedback": {
        if (message.less === null) {
          const s = this.parked.get(message.suggestion)
          if (s) d.suggestions = [s, ...d.suggestions]
        } else {
          const s = d.suggestions.find((x) => x.id === message.suggestion)
          if (s) this.parked.set(s.id, s)
          d.suggestions = d.suggestions.filter((x) => x.id !== message.suggestion)
        }
        return this.emit({ type: "suggestions", id: message.id, suggestions: d.suggestions, used: this.used }, 140)
      }
      case "suggestions.settings": {
        const { kinds, unmute, mute, on, brief_at } = message
        const off = new Set([unmute ?? []].flat())
        const muted = [...d.proactive.muted.filter((m) => !off.has(m.id)), ...[mute ?? []].flat().filter((id) => !d.proactive.muted.some((m) => m.id === id)).map((id) => ({ id, label: id }))]
        d.proactive = { ...d.proactive, on: on ?? d.proactive.on, brief_at: brief_at ?? d.proactive.brief_at, kinds: { ...d.proactive.kinds, ...kinds }, muted }
        return this.emit({ type: "suggestions.settings", id: message.id, ...d.proactive }, 140)
      }
      case "catchup.get": {
        const day = (offset: number, h: number, m = 0) => { const t = new Date(clock()); return new Date(t.getFullYear(), t.getMonth(), t.getDate() + offset, h, m).getTime() }
        const sam = { name: "Sam Lee", handle: "@sam" }
        const priya = { name: "Priya Raman", handle: "@priya" }
        const next = (weekday: number) => ((weekday - new Date(clock()).getDay() + 7) % 7) || 7
        const wed = next(3)
        const thu = next(4)
        const review = { id: "googlecalendar:launch-review", calendar: "google:karan@hey.com", title: "Launch review", start: day(1, 10), end: day(1, 11), attendees: [{ name: "Karan Kang", you: true, organizer: true, status: "yes" as const }, { ...sam, status: "yes" as const }] }
        return this.emit({ type: "catchup", id: message.id, suggestion: message.suggestion, summary: "2 deadlines, today and Wed. 1 meeting to move", rows: [
          { item: "slack:D02:1801", who: "Sam Lee", ask: "Pricing page copy for legal", due_at: day(wed, 0), due_all_day: true, message: { from: sam, at: clock() - 80 * MIN, app: "slack", where: "DM", text: "Did the pricing page copy land? Legal wants a look by Wednesday.", url: "https://slack.com" } },
          { item: "slack:C08:1802", who: "Sam Lee", ask: "Move the launch review", move: { event: review, slots: [day(thu, 10, 30), day(thu, 14)] }, message: { from: sam, at: clock() - 50 * MIN, app: "slack", where: "#remy-launch", text: "Can we move the launch review to Thursday?", url: "https://slack.com" } },
          { item: "slack:C08:1732", who: "Priya Raman", ask: "Notes on the onboarding copy", due_at: day(0, 16), message: { from: priya, at: clock() - 38 * MIN, app: "slack", where: "#remy-launch", text: "Can you look at the onboarding copy before 4? I left comments on the second screen, mostly the permissions step.", url: "https://slack.com" } },
        ] }, 1100)
      }
    }
  }

  private handleTaskHelp(message: Outbound) {
    switch (message.type) {
      case "task.errand": {
        const checked = clock() - 2 * MIN
        const dmv = (path: string) => ({ url: "https://www.dmv.ca.gov/portal/vehicle-registration/" + path, site: "dmv.ca.gov", checked_at: checked })
        if (message.task.id === "t5") return this.emit({ type: "errand", id: message.id, task: "t5", checked_at: checked, next: { kind: "fill_form", label: "Fill in the renewal form", url: "https://www.dmv.ca.gov/portal/vehicle-registration/vehicle-registration-renewal/" }, options: [], facts: [
          { label: "Fee", text: "Set by your car's value and county; your renewal notice shows the exact amount", source: dmv("registration-fees/") },
          { label: "What you need", text: "Plate number, last 5 digits of the VIN, insurance, and a smog check on file if due", source: dmv("vehicle-registration-renewal/") },
          { label: "Deadline", text: "No grace period: 1 to 10 days late adds $20 plus 10% of the vehicle license fee", source: dmv("registration-fees/penalties/") },
          { label: "Where", text: "Online at dmv.ca.gov, or pay cash at a DMV kiosk", source: dmv("vehicle-registration-renewal/") },
        ] }, 1400)
        if (message.task.id === "t12") return this.emit({ type: "errand", id: message.id, task: "t12", checked_at: checked, next: { kind: "save_note", label: "Save these to a note" }, facts: [], options: [
          { name: "IKEA MITTZON, 47¼ × 23⅝ in", price: "$499.99", why: "Electric, with dual motors", source: { url: "https://www.ikea.com/us/en/p/mittzon-desk-sit-stand-electric-white-s19526130/", site: "ikea.com", checked_at: checked } },
          { name: "IKEA RELATERA, 46⅛ × 23⅝ in", price: "$169.99", why: "Cheapest; you raise it with a crank", source: { url: "https://www.ikea.com/us/en/p/relatera-desk-sit-stand-white-s99552865/", site: "ikea.com", checked_at: checked } },
        ] }, 1400)
        return this.emit({ type: "errand", id: message.id, task: message.task.id, facts: [], options: [], checked_at: clock() }, 600)
      }
      case "task.help": {
        const step = message.step === true
        this.emit({ type: "ok", id: message.id }, 40)
        const now = clock()
        this.emit({ type: "turn", turn: { id: message.id, conversation: "c-live", at: now, who: "you", via: "typed", text: !step ? "Help me with this task." : message.task.id === "t12" ? "Save what you looked up for this task to a new note." : "Fill in this task's form on its official page, then stop there. Don't submit, pay, sign or send anything." } }, 60)
        this.emit({ type: "voice", state: "thinking" }, 80)
        const text = message.task.id === "t5"
          ? step ? "Opening the renewal on dmv.ca.gov now. I'll fill in your plate and VIN, then stop at payment for you." : "Your car registration expired yesterday, and California has no grace period. Want me to fill in the renewal form on dmv.ca.gov? Paying stays with you."
          : message.task.id === "t12" && step ? "Saving both desks to a note now: the electric IKEA MITTZON at $499.99 and the hand-crank IKEA RELATERA at $169.99." : "What would help most with it?"
        this.emit({ type: "turn", turn: { id: message.id + ":remy", conversation: "c-live", at: now + 1500, who: "remy", text } }, 1500)
        return this.emit({ type: "voice", state: "standby" }, 1520)
      }
    }
  }

  private handleSettings(message: Outbound) {
    const d = this.data
    switch (message.type) {
      case "wake.settings": {
        d.settings = { ...d.settings, wake: { on: message.on } }
        this.emit({ type: "settings", settings: d.settings }, 120)
        return this.emit({ type: "ok", id: message.id }, 120)
      }
      case "eyes.settings": {
        d.settings = { ...d.settings, eyes: { calibrated: false, ...d.settings.eyes, on: message.on, camera: "allowed" } }
        this.emit({ type: "settings", settings: d.settings }, 120)
        if (message.on && !d.settings.eyes?.calibrated) setTimeout(() => void this.send({ type: "eyes.calibrate", id: "mock-calibrate" }), 400)
        return this.emit({ type: "ok", id: message.id }, 120)
      }
      case "eyes.calibrate": {
        d.settings = { ...d.settings, eyes: { on: true, camera: "allowed", ...d.settings.eyes, calibrated: true } }
        this.emit({ type: "settings", settings: d.settings }, 1600)
        return this.emit({ type: "ok", id: message.id }, 1600)
      }
      case "quick.pin":
        d.quick = d.quick.map((q) => (q.text === message.text ? { ...q, pinned: message.pinned } : q))
        return this.emit({ type: "quick", items: d.quick }, 120)
      case "quick.remove":
        d.quick = d.quick.filter((q) => q.text !== message.text)
        return this.emit({ type: "quick", items: d.quick }, 120)
      case "place.set":
        if (import.meta.env.MODE === "day-strip") return this.emit({ type: "error", id: message.id, error: "Sample location only" }, 0)
        d.place = message.place
        brainWeather(message.place).then((w) => this.emit({ type: "weather", ...w }, 0)).catch(() => {})
        return this.emit({ type: "place", ...message.place }, 160)
      case "permission.request":
        d.settings = { ...d.settings, apps: d.settings.apps.map((a) => (a.app === message.app ? { ...a, granted: true } : a)) }
        return this.emit({ type: "settings", settings: d.settings }, 1100)
      case "feedback.send":
        return this.emit({ type: "ok", id: message.id }, 600)
      case "settings.set":
        if (message.key.startsWith("alerts_") && d.settings.alerts) {
          const field = ({ alerts_notify: "notify", alerts_speak: "speak", alerts_quiet_nights: "quiet_nights" } as const)[message.key as "alerts_notify" | "alerts_speak" | "alerts_quiet_nights"]
          d.settings = { ...d.settings, alerts: { ...d.settings.alerts, [field]: message.on, ...(field === "notify" && message.on ? { permission: "on" } : {}) } }
        } else d.settings = { ...d.settings, [message.key]: message.key === "login" ? (message.on ? "on" : "off") : message.on }
        return this.emit({ type: "settings", settings: d.settings }, 120)
      case "update.check":
      case "logs.export":
      case "account.sign_out":
      case "remy.remove":
        return this.emit({ type: "ok", id: message.id }, 700)
      case "travel.get": {
        const minutes = Object.entries(drives).find(([name]) => message.place.includes(name))?.[1]
        if (this.mode === "offline") return this.emit({ type: "travel", id: message.id, event: message.event, unavailable: "location" }, 300)
        if (minutes === undefined) return this.emit({ type: "travel", id: message.id, event: message.event, unavailable: "place" }, 300)
        return this.emit({ type: "travel", id: message.id, event: message.event, minutes, mode: "drive", leave_by: Math.floor((message.start - minutes * MIN) / (5 * MIN)) * 5 * MIN }, 300)
      }
      case "open":
        return this.emit({ type: "ok", id: message.id }, 50)
      case "window.close":
        return
    }
  }
}

type Raw = { s: string; n: string; l?: string; c: string[]; d: string; a: "managed" | "none" | "unavailable"; k: number }
let catalogData: Promise<{ apps: Raw[]; names: Record<string, string> }> | undefined
const loadCatalog = () => (catalogData ??= import("@/data/catalog.json").then((m) => m.default as unknown as { apps: Raw[]; names: Record<string, string> }))
