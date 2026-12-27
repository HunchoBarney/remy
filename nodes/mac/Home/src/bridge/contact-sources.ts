import type { MailRow } from "@/lib/mail"
import { clock } from "@/lib/clock"
import { FRESH_MS, type ContactDirectory, type Read } from "./contacts"
import type { MailDeadline } from "./mail-find"
import type { CalEvent, Inbound } from "./types"

export type FindMail = (query: string, limit?: number, deadline?: MailDeadline) => Promise<{ rows: MailRow[]; errors: string[] }>
type Ask = { kind: "photo" | "chat"; key: string } | { kind: "meetings"; from: number; to: number; at: number; timer: ReturnType<typeof setTimeout> }

const DAY = 86_400_000
const MEETING_DAYS = 45
/** The most events the brain reads from one calendar at a time, earliest first. */
const EVENT_PAGE = 250
const ANSWER_MS = 20_000
const KEEP = 200

const keep = <T,>(record: Record<string, T>, key: string, value: T) =>
  Object.fromEntries([...Object.entries(record).filter(([other]) => other !== key).slice(1 - KEEP), [key, value]])

/** Where to read on from when a calendar filled its page, so its newest meetings aren't the ones left out. */
function nextPage(events: CalEvent[]) {
  const pages = new Map<string, { count: number; last: number }>()
  for (const { calendar, start } of events) {
    const page = pages.get(calendar) ?? { count: 0, last: start }
    pages.set(calendar, { count: page.count + 1, last: Math.max(page.last, start) })
  }
  const full = [...pages.values()].filter(page => page.count >= EVENT_PAGE).map(page => page.last)
  return full.length ? Math.min(...full) : undefined
}

/** Asks for everything between him and the people he opens: their meetings, mail, texts and photo. */
export class ContactSources {
  readonly readAt = new WeakMap<CalEvent | MailRow, number>()
  private asks = new Map<string, Ask>()
  private epoch = 0
  private sequence = 0
  private directory: ContactDirectory

  constructor(directory: ContactDirectory) {
    this.directory = directory
    directory.sources = this
  }

  /** Reads the weeks either side of today, the past first so the calendar both halves watch stays the one with today in it. */
  loadMeetings(again = false) {
    const { meetings } = this.directory.snapshot()
    if (meetings?.state === "loading" || (!again && meetings?.state === "ready" && Date.now() - meetings.at < FRESH_MS)) return
    const today = new Date(clock()).setHours(0, 0, 0, 0)
    this.drop("meetings")
    this.directory.set({ meetings: { rows: meetings?.rows ?? [], state: "loading", at: Date.now() } })
    this.askMeetings(today - MEETING_DAYS * DAY, today)
    this.askMeetings(today, today + MEETING_DAYS * DAY)
  }

  private askMeetings(from: number, to: number) {
    const id = `contacts-meetings-${++this.sequence}`
    const timer = setTimeout(() => this.answer({ type: "error", id, error: "" }), ANSWER_MS)
    this.asks.set(id, { kind: "meetings", from, to, at: Date.now(), timer })
    this.directory.send({ type: "calendar.get", id, from, to, prep: "later" })
  }

  /** Who he writes to, from his newest sent mail. */
  loadSent(find: FindMail) {
    const { sent } = this.directory.snapshot()
    if (sent && (sent.state === "loading" || Date.now() - sent.at < FRESH_MS)) return
    void this.read(find, "in:sent", 50, sent, sent => this.directory.set({ sent }), this.readAt)
  }

  loadMail(query: string, find: FindMail, again = false) {
    const prior = this.directory.snapshot().mail[query]
    if (prior && (prior.state === "loading" || (!again && Date.now() - prior.at < FRESH_MS / 5))) return
    void this.read(find, query, 25, prior, read => this.directory.set({ mail: keep(this.directory.snapshot().mail, query, read) }))
  }

  private async read(find: FindMail, query: string, limit: number, prior: Read<MailRow> | undefined, save: (read: Read<MailRow>) => void, readAt?: WeakMap<MailRow, number>) {
    const { epoch } = this
    save({ rows: prior?.rows ?? [], state: "loading", at: Date.now() })
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline: MailDeadline = { expired: false }
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        deadline.expired = true
        if (deadline.stop) deadline.stop()
        else reject()
      }, ANSWER_MS)
    })
    const found = await Promise.race([Promise.resolve().then(() => find(query, limit, deadline)), late]).catch(() => undefined)
    clearTimeout(timer)
    if (epoch !== this.epoch) return
    const at = Date.now()
    if (readAt && found) for (const row of found.rows) readAt.set(row, at)
    const partly = found?.errors.length ? prior?.rows.filter(row => !found.rows.some(other => other.account === row.account)) ?? [] : []
    save(found ? { rows: [...found.rows, ...partly], state: found.errors.length ? "failed" : "ready", at } : { rows: prior?.rows ?? [], state: "failed", at })
  }

  loadPhoto(contact: string) {
    if (contact in this.directory.snapshot().photos) return
    this.ask("photo", contact, id => this.directory.send({ type: "contacts.photo", id, contact }))
  }

  loadChat(who: { contact: string } | { handle: string }) {
    this.ask("chat", "contact" in who ? who.contact : who.handle, id => this.directory.send({ type: "contacts.messages", id, ...who }))
  }

  private ask(kind: "photo" | "chat", key: string, send: (id: string) => void) {
    for (const [id, ask] of this.asks) if (ask.kind === kind && ask.key === key) this.asks.delete(id)
    const id = `contacts-${kind}-${++this.sequence}`
    this.asks.set(id, { kind, key })
    send(id)
  }

  /** Files an answer under whoever it was asked for, so one that lands after he has moved on never shows on someone else. */
  answer(message: Inbound) {
    const id = "id" in message ? message.id : undefined
    const ask = id ? this.asks.get(id) : undefined
    if (!id || !ask) return
    if (ask.kind !== "meetings") {
      this.asks.delete(id)
      if (message.type === "contacts.photo") this.directory.set({ photos: keep(this.directory.snapshot().photos, ask.key, message.photo ?? "") })
      if (message.type === "contacts.messages") this.directory.set({ chats: keep(this.directory.snapshot().chats, ask.key, message.messages) })
      return
    }
    const { meetings } = this.directory.snapshot()
    if (!meetings || (message.type === "calendar" && message.part === "mac")) return
    clearTimeout(ask.timer)
    this.asks.delete(id)
    if (message.type !== "calendar" || !Array.isArray(message.events)) return this.directory.set({ meetings: { ...meetings, state: "failed" } })
    const rest = nextPage(message.events)
    if (rest !== undefined && rest > ask.from) this.askMeetings(rest, ask.to)
    const fresh = new Map(message.events.filter(event => event.attendees?.length).map(event => [event.id, event]))
    const at = Date.now()
    const readAt = ask.at - Math.max(0, message.age ?? 0)
    for (const event of fresh.values()) this.readAt.set(event, readAt)
    const waiting = [...this.asks.values()].some(other => other.kind === "meetings")
    this.directory.set({
      calendars: message.calendars,
      meetings: {
        rows: [...meetings.rows.filter(event => !fresh.has(event.id) && (event.start < ask.from || event.start >= ask.to)), ...fresh.values()],
        state: meetings.state === "failed" ? "failed" : waiting ? "loading" : "ready", at,
      },
    })
  }

  keepMeetingTimes(before: CalEvent[], after: CalEvent[]) {
    const times = new Map(before.map(event => [event.id, this.readAt.get(event)]))
    for (const event of after) {
      const at = times.get(event.id)
      if (at !== undefined) this.readAt.set(event, at)
    }
  }

  drop(...kinds: Ask["kind"][]) {
    for (const [id, ask] of this.asks) {
      if (!kinds.includes(ask.kind)) continue
      if (ask.kind === "meetings") clearTimeout(ask.timer)
      this.asks.delete(id)
    }
  }

  forget() {
    this.epoch++
    this.drop("photo", "chat", "meetings")
  }
}

export const sourcesOf = (directory: ContactDirectory) => directory.sources ?? new ContactSources(directory)
