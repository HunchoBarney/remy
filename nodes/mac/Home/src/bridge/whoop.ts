import { homeKey, WHOOP_LINE_KEY } from "./snapshot"
import type { Inbound, Outbound } from "./types"

export type WhoopState = "needs_setup" | "signed_out" | "connected" | "expired" | "unconfirmed"
/** `missing`: the server secrets that aren't set. `lost`: only he can end the old sign-in now, in WHOOP's app. */
export interface WhoopStatus { state: WhoopState; missing?: string[]; lost?: true }
type Scored = "scored" | "pending" | "unscorable"
/** Minutes, and times in milliseconds. `offset` is how far his clock was from UTC where he slept, in minutes. */
export interface WhoopSleep { state: Scored; start: number; end: number; offset: number; asleep?: number; light?: number; deep?: number; rem?: number; awake?: number; performance?: number }
export interface WhoopRecovery { state: Scored | "none" | "unavailable"; score?: number; hrv?: number; resting?: number; calibrating?: true }
export type WhoopReading = { state: "ok"; sleep: WhoopSleep; recovery: WhoopRecovery } | { state: "none" | "signed_out" } | { state: "unavailable"; retry_after?: number }

export type WhoopIn =
  | ({ type: "whoop"; id?: string } & WhoopStatus)
  | { type: "whoop.connect"; id: string; url: string }
  | ({ type: "whoop.day"; id: string } & WhoopReading)
export type WhoopOut =
  | { type: "whoop.status" | "whoop.connect" | "whoop.day"; id: string }
  | { type: "whoop.disconnect"; id: string; removed?: true }

export const WHOOP_FEATURE = "whoop"
export const WHOOP_GUIDE = "https://github.com/HunchoBarney/remy/blob/main/docs/whoop.md"
const MINUTE = 60_000
/** Remy's server gives WHOOP 15 s for each request, and a read or a disconnect can take a few. */
const ANSWER_MS: Record<WhoopOut["type"], number> = { "whoop.status": 15_000, "whoop.connect": 15_000, "whoop.day": MINUTE, "whoop.disconnect": MINUTE }
/** How long the sign-in link works. */
const LINK_MS = 10 * MINUTE
/** While it shows, a reading is asked for again after this long, sooner when WHOOP wasn't done or couldn't be read. */
const AGAIN_MS = 30 * MINUTE
const SOON_MS = 5 * MINUTE

export interface WhoopView {
  status: WhoopStatus | null
  /** Last night and today, only while something shows them. */
  reading: WhoopReading | null
  /** The sign-in page is open in his browser. */
  waiting: boolean
  busy: "connect" | "disconnect" | null
  /** He disconnected here and WHOOP said the sign-in is over. */
  confirmed: boolean
  /** His day had WHOOP's line the last time Home was open, so its space is kept until the status is known. */
  kept: boolean
  error?: string
}
const empty: WhoopView = { status: null, reading: null, waiting: false, busy: null, confirmed: false, kept: false }

/** Whether his day has WHOOP's line. */
export const hasLine = (status: WhoopStatus) => status.state === "connected" || status.state === "expired"

function readLine() {
  try {
    const key = homeKey()
    return key !== null && localStorage.getItem(WHOOP_LINE_KEY) === key
  } catch { return false }
}

function keepLine(has: boolean) {
  try {
    const key = homeKey()
    if (has && key) localStorage.setItem(WHOOP_LINE_KEY, key)
    else localStorage.removeItem(WHOOP_LINE_KEY)
  } catch { /* Next time the line comes in once it is known. */ }
}

/**
 * His WHOOP as Home sees it. It has its own store: a reading never reaches the saved Home or the rest of Home's state, and
 * it is dropped as soon as nothing shows it.
 */
export class WhoopLink {
  private state: WhoopView = { ...empty, kept: readLine() }
  private listeners = new Set<() => void>()
  private pending = new Map<string, { type: WhoopOut["type"]; timer: ReturnType<typeof setTimeout> }>()
  private watching = 0
  private again?: ReturnType<typeof setTimeout>
  private link?: ReturnType<typeof setTimeout>
  private retry?: ReturnType<typeof setTimeout>
  private sequence = 0

  constructor(private post: (message: Outbound) => void) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  snapshot = () => this.state

  private set(change: Partial<WhoopView>) {
    this.state = { ...this.state, ...change }
    this.listeners.forEach((listener) => listener())
  }

  private ask(type: WhoopOut["type"], removed = false) {
    this.drop(type)
    const id = `whoop-${Date.now().toString(36)}-${++this.sequence}`
    this.pending.set(id, { type, timer: setTimeout(() => this.failed(id, "Remy didn't confirm that. Check before trying again."), ANSWER_MS[type]) })
    this.post((removed ? { type, id, removed } : { type, id }) as WhoopOut)
  }

  /** Stops waiting for an answer, so a late one is ignored. */
  private drop(type: WhoopOut["type"]) {
    for (const [id, ask] of this.pending) if (ask.type === type) this.take(id)
  }

  private take(id: string) {
    const ask = this.pending.get(id)
    if (ask) clearTimeout(ask.timer)
    this.pending.delete(id)
    return ask
  }

  private failed(id: string, error: string) {
    const ask = this.take(id)
    if (ask?.type === "whoop.day") this.read({ state: "unavailable" })
    else if (ask?.type === "whoop.status") {
      if (!this.state.status) this.set({ reading: { state: "unavailable" } })
      this.retry = setTimeout(() => this.load(), MINUTE)
    }
    else if (ask?.type === "whoop.connect") this.set({ busy: null, error: "Couldn't open WHOOP's sign-in. Try again." })
    else if (ask?.type === "whoop.disconnect") {
      this.set({ busy: null, error })
      this.load()
    }
  }

  load() {
    clearTimeout(this.retry)
    this.ask("whoop.status")
  }

  connect() {
    if (this.state.busy) return
    this.set({ busy: "connect", confirmed: false, error: undefined })
    this.ask("whoop.connect")
  }

  /** Puts the sign-in out of mind here; the page in his browser still works until its link runs out. */
  cancel() {
    clearTimeout(this.link)
    this.set({ waiting: false })
  }

  /** `removed`: he says he ended it in WHOOP's app himself. */
  disconnect(removed = false) {
    if (this.state.busy) return
    this.cancel()
    this.set({ busy: "disconnect", error: undefined })
    this.ask("whoop.disconnect", removed)
  }

  clearError() {
    if (this.state.error) this.set({ error: undefined })
  }

  /** Something shows last night: ask WHOOP now, and keep nothing once the last of them is gone. */
  watch() {
    if (++this.watching === 1) this.refresh()
    return () => {
      if (--this.watching) return
      this.forget()
    }
  }

  refresh() {
    clearTimeout(this.again)
    if (!this.watching || this.state.status?.state !== "connected") return
    if (this.state.reading?.state === "unavailable") this.set({ reading: null })
    this.ask("whoop.day")
  }

  private forget() {
    clearTimeout(this.again)
    this.drop("whoop.day")
    if (this.state.reading) this.set({ reading: null })
  }

  private read(reading: WhoopReading) {
    if (!this.watching) return
    if (reading.state === "signed_out") {
      this.forget()
      // Should the server still call it connected, a reading is asked for again.
      this.again = setTimeout(() => this.refresh(), MINUTE)
      return this.load()
    }
    const soon = reading.state !== "ok" || reading.sleep.state === "pending" || ["pending", "none", "unavailable"].includes(reading.recovery.state)
    const wait = Math.max(soon ? SOON_MS : AGAIN_MS, reading.state === "unavailable" ? (reading.retry_after ?? 0) * 1000 : 0)
    clearTimeout(this.again)
    this.again = setTimeout(() => this.refresh(), wait)
    this.set({ reading })
  }

  /** A sign-in Remy still asks WHOOP to end is only ever over because WHOOP said so. */
  private became(status: WhoopStatus) {
    const was = this.state.status?.state
    const confirmed = status.state === "signed_out" && (this.state.confirmed || (was === "unconfirmed" && !this.state.status?.lost))
    if (status.state === "connected") clearTimeout(this.link)
    keepLine(hasLine(status))
    this.set({ status, confirmed, ...(status.state === "connected" ? { waiting: false, error: undefined } : {}) })
    if (status.state !== "connected") this.forget()
    else if (was !== "connected") this.refresh()
  }

  /** Takes every WHOOP frame, and errors that answer a WHOOP request; false leaves the message to the rest of Home. */
  receive(message: Inbound): boolean {
    const id = "id" in message ? message.id : undefined
    if (message.type !== "whoop" && message.type !== "whoop.connect" && message.type !== "whoop.day") {
      if (!id?.startsWith("whoop-")) return false
      if (message.type === "error") this.failed(id, /\s/.test(message.error) ? message.error : "Remy couldn't do that. Try again in a minute.")
      return true
    }
    const ask = id ? this.take(id) : undefined
    if (id && !ask) return true
    if (message.type === "whoop.day") {
      const { type: _type, id: _id, ...reading } = message
      this.read(reading as WhoopReading)
    } else if (message.type === "whoop.connect") {
      clearTimeout(this.link)
      this.link = setTimeout(() => this.cancel(), LINK_MS)
      this.set({ busy: null, waiting: true })
      this.post({ type: "open", id: `whoop-open-${++this.sequence}`, target: message.url })
    } else {
      const ended = ask?.type === "whoop.disconnect"
      const { state, missing, lost } = message
      if (ended || ask?.type === "whoop.connect") this.set({ busy: null })
      this.became({ state, ...(missing ? { missing } : {}), ...(lost ? { lost } : {}) })
    }
    return true
  }

  /** The socket dropped: nothing in flight can be answered on the next one, which starts by asking again. */
  disconnected() {
    const cut = [...this.pending.values()].some(({ type }) => type === "whoop.disconnect")
    for (const id of [...this.pending.keys()]) this.take(id)
    clearTimeout(this.retry)
    this.forget()
    if (this.state.busy) this.set({ busy: null, ...(cut ? { error: "The connection dropped before Remy confirmed that." } : {}) })
  }

  clear() {
    for (const id of [...this.pending.keys()]) this.take(id)
    clearTimeout(this.again)
    clearTimeout(this.link)
    clearTimeout(this.retry)
    this.set({ ...empty, error: undefined })
  }
}
