import type { MailRow } from "@/lib/mail"
import { clock } from "@/lib/clock"
import { addressNames, directory, mailWork, meetingWork, namedPeople, type Contact } from "@/lib/contacts"
import type { SavedContact } from "@/work/model"
import type { ContactSources } from "./contact-sources"
import { homeKey } from "./snapshot"
import type { CalEvent, CalendarSource, ChatMessage, ConnectedApp, ContactWork, Inbound, KnownName, MacContact, NodeIn, NodeOut, Settings } from "./types"

/** What one source has said so far: rows show while it is asked again, and a failure keeps them. */
export interface Read<T> { rows: T[]; state: "loading" | "ready" | "failed"; at: number }

export interface Directory {
  work?: ContactWork[] | null
  names?: KnownName[]
  mac: MacContact[]
  /** Everyone he saved in Remy. Unset where Remy can't keep them. */
  saved?: SavedContact[]
  status: "off" | "reading" | "ready" | "denied" | "unavailable"
  pinned: string[]
  focus?: { id: string; revision: number }
  meetings?: Read<CalEvent>
  calendars: CalendarSource[]
  sent?: Read<MailRow>
  /** Each opened person's mail, by the search that found it. */
  mail: Record<string, Read<MailRow>>
  /** Each opened person's texts, by card id or handle. */
  chats: Record<string, ChatMessage[]>
  /** Each opened card's photo, "" when it has none, and those of the ones he saved by `photoKey`. */
  photos: Record<string, string>
}

/** Where he was in Contacts, kept while Home is open so coming back lands on the same person and the same scroll. */
interface Place { scope?: "all" | "recent" | "pinned" | `org:${string}` | `app:${string}`; query: string; id?: string; /** Unset when the list should find its person instead. */ list?: number; pages: Map<string, number>; focused?: number }
const start = (): Place => ({ query: "", list: 0, pages: new Map() })

/** `named` and `names` are only for showing people; `all` is who he can write to. `names` can hold what a sender calls himself, `cards` only what his own contacts do. */
export interface Everyone { all: Contact[]; named: Contact[]; names: Map<string, string>; cards: Map<string, string>; events: CalEvent[] }

const nobody = new Map<string, string>()
const cardsOf = (saved: SavedContact[] = []) => saved.map(card => ({ name: card.name, organization: card.company ?? "", emails: card.emails.map(email => email.value) }))
const empty: Directory = { mac: [], status: "off", pinned: [], calendars: [], mail: {}, chats: {}, photos: {} }

export const FRESH_MS = 5 * 60_000

/** Where someone's photo is kept. A new picture of someone he saved has a new key. */
export const photoKey = (person: Contact) => person.mac ? person.ids[0].slice(4) : person.saved?.photo ? person.ids[0] + ":" + person.saved.photo : undefined

/** A pin is saved as a mark of the person's id, so no address is written to disk. */
export function mark(id: string) {
  const hash = (seed: number) => {
    for (const char of id) seed = Math.imul(seed ^ char.codePointAt(0)!, 0x01000193) >>> 0
    return seed.toString(36)
  }
  return hash(0x811c9dc5) + "." + hash(0x9e3779b9)
}

const pinsKey = () => { const key = homeKey(); return key && `remy.contacts.pins.${key}` }
function savedPins(): string[] {
  try {
    const pins = JSON.parse(localStorage.getItem(pinsKey() ?? "") ?? "[]")
    return Array.isArray(pins) ? pins.filter(pin => typeof pin === "string") : []
  } catch { return [] }
}

type Send = (message: Extract<NodeOut, { type: "contacts.mac" | "contacts.photo" | "contacts.messages" }> | { type: "calendar.get"; id: string; from: number; to: number; prep: "later" }) => void

export class ContactDirectory {
  private state: Directory = { ...empty, pinned: savedPins() }
  place = start()
  private listeners = new Set<() => void>()
  private request?: string
  private changedApps = new Set<string>()
  private refreshing = new Set<string>()
  private retiredMail = new Set<string>()
  private kept = new Map<string, Set<string>>()
  private active?: Set<string>
  private sequence = 0
  private timer?: ReturnType<typeof setTimeout>
  /** When Mac Contacts and the contacts he saved in Remy last arrived, and when each app in the brain's list was last read. */
  readAt = 0
  savedAt = 0
  workAt = new Map<string, number>()
  /** Whether the brain's list has everyone, with no app still being read or only partly read. */
  whole = false
  /** What the open Contacts area asks for, made by that area so Home starts without it. */
  sources?: ContactSources
  private known?: { from: unknown[]; people: Everyone }
  private called?: { saved: SavedContact[]; names: Map<string, string> }
  private picture?: (contact: string) => Promise<string>
  private reading = new Set<string>()
  readonly send: Send

  constructor(send: Send) {
    this.send = send
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  snapshot = () => this.state

  set(change: Partial<Directory>) {
    this.state = { ...this.state, ...change }
    this.listeners.forEach(listener => listener())
  }

  beginFeed() {
    this.refreshing = new Set(this.changedApps)
  }

  inventory(previous: ConnectedApp[], next: ConnectedApp[] | undefined, removed?: { slug: string; mailKey?: string; keep?: string[] }) {
    const retire = (slug: string) => {
      this.changedApps.add(slug)
      this.refreshing.delete(slug)
      this.kept.delete(slug)
    }
    if (removed?.mailKey) this.retiredMail.add(`${removed.slug}:${removed.mailKey}`)
    else if (removed?.keep) {
      const earlier = this.changedApps.has(removed.slug) ? this.kept.get(removed.slug) ?? new Set() : undefined
      retire(removed.slug)
      this.kept.set(removed.slug, new Set(removed.keep.filter(key => !earlier || earlier.has(key))))
    } else if (removed) {
      retire(removed.slug)
      this.active?.delete(removed.slug)
    }
    if (next) this.active = new Set(next.filter(app => app.status === "connected").map(app => app.slug))
    for (const app of previous) {
      if (!next || app.status !== "connected" || (removed?.mailKey && removed.slug === app.slug)) continue
      if (!next.some(a => a.slug === app.slug && a.status === "connected" && (a.accounts && app.accounts ? true : a.account === app.account))) retire(app.slug)
    }
    if (this.state.work) this.set({ work: this.state.work.filter(row => this.visible(row.id, row.app)), names: this.state.names?.filter(row => this.visible(row.id, row.app)) })
  }

  private visible(id: string, app: string) {
    const mailKey = id.split(":", 2)[1]
    return (!this.changedApps.has(app) || this.kept.get(app)?.has(mailKey) === true) && (!this.active || this.active.has(app)) && !this.retiredMail.has(`${app}:${mailKey}`)
  }

  mailVisible(id: string) {
    const scope = /(?:^|:)((gmail|outlook):[^:]+)/.exec(id)
    return !scope || this.visible(scope[1], scope[2])
  }

  /** `unread`: apps whose people in this list are from an earlier read, or missing. */
  update(work?: ContactWork[], names?: KnownName[], unread: string[] = []) {
    for (const slug of this.refreshing) {
      if (!this.active?.has(slug)) continue
      this.changedApps.delete(slug)
      this.kept.delete(slug)
    }
    this.refreshing.clear()
    this.whole = !unread.length
    for (const { app } of work ?? []) if (!unread.includes(app)) this.workAt.set(app, Date.now())
    this.set({ work: work?.filter(row => this.visible(row.id, row.app)) ?? null, names: names?.filter(row => this.visible(row.id, row.app)) })
  }

  /** What the home keeps now, and how to read one of their pictures. */
  keep(saved: SavedContact[] | undefined, picture?: (contact: string) => Promise<string>) {
    this.picture = picture
    if (saved === this.state.saved) return
    this.savedAt = Date.now()
    this.set({ saved })
  }

  /** What the people he saved in Remy are called, by address. It stays while they are read again. */
  savedNames = () => {
    const { saved } = this.state
    if (saved && this.called?.saved !== saved) this.called = { saved, names: addressNames(cardsOf(saved), []) }
    return this.called?.names ?? nobody
  }

  /** Reads the picture of someone he saved, once for each picture. */
  loadPicture(person: Contact) {
    const key = person.saved && photoKey(person)
    if (!key || !this.picture || key in this.state.photos || this.reading.has(key)) return
    this.reading.add(key)
    this.picture(person.saved!.id).then(photo => {
      if (this.state.saved?.some(card => card.id === person.saved!.id)) this.set({ photos: { ...this.state.photos, [key]: photo } })
    }, () => {}).finally(() => this.reading.delete(key))
  }

  select(id: string) {
    this.set({ focus: { id, revision: (this.state.focus?.revision ?? 0) + 1 } })
  }

  pin(person: Pick<Contact, "ids">) {
    const marks = person.ids.map(mark)
    const others = this.state.pinned.filter(pin => !marks.includes(pin))
    const pinned = others.length < this.state.pinned.length ? others : [...others, ...marks]
    this.set({ pinned })
    const key = pinsKey()
    try { if (key) localStorage.setItem(key, JSON.stringify(pinned)) } catch { /* private mode */ }
  }

  /** Everyone from every source, worked out once for as long as those sources stay as they are. */
  people(apps: ConnectedApp[]): Everyone {
    const { mac, saved, work, names: called, meetings, calendars, sent } = this.state
    const live = apps.filter(app => app.status === "connected")
    const keys = live.map(app => [app.slug, app.name, ...app.accounts?.filter(a => a.status === "connected" && !a.removal).map(a => a.key) ?? ["any"]].join(" "))
    const today = new Date(clock()).setHours(0, 0, 0, 0)
    const from = [mac, saved, work, called, meetings?.rows, calendars, sent?.rows, keys.join("\n"), today]
    if (this.known?.from.every((part, i) => part === from[i])) return this.known.people
    const events = this.liveEvents(live)
    const rows = [...work ?? [], ...mailWork(this.liveMail(sent?.rows ?? [], live)), ...meetingWork(events, calendars)]
    const all = directory(mac, rows, apps, clock(), saved)
    const own = [...mac, ...cardsOf(saved)], names = addressNames(own, [...rows, ...called ?? []])
    const people = { all, named: namedPeople(all, names), names, cards: addressNames(own, []), events }
    this.known = { from, people }
    return people
  }

  /** Rows from mailboxes that are still connected. */
  liveMail(rows: MailRow[], apps: ConnectedApp[]) {
    const gmail = apps.find(app => app.slug === "gmail" && app.status === "connected")
    if (!gmail) return []
    const accounts = gmail.accounts?.filter(a => a.status === "connected" && !a.removal).map(a => a.key)
    return accounts ? rows.filter(row => accounts.includes(row.account)) : rows
  }

  private liveEvents(apps: ConnectedApp[]) {
    const calendars = new Map(this.state.calendars.map(calendar => [calendar.id, calendar]))
    return (this.state.meetings?.rows ?? []).filter(event => {
      const calendar = calendars.get(event.calendar)
      const app = apps.find(app => app.slug === calendar?.source)
      return app && (!calendar?.connection_key || !app.accounts || app.accounts.some(a => a.key === calendar.connection_key && a.status === "connected" && !a.removal))
    })
  }

  /** A meeting this directory has read, for the event card. */
  meeting(id: string) {
    return this.state.meetings?.rows.find(event => event.id === id)
  }

  /** Marks his new answer on the meetings this directory has read. `again`: Google may keep another on some, so they are read once more. */
  answered(said: (events: CalEvent[]) => CalEvent[], again: boolean) {
    const { meetings } = this.state
    if (!meetings) return
    const reread = again || meetings.state === "loading"
    const rows = said(meetings.rows)
    if (rows !== meetings.rows) this.sources?.keepMeetingTimes(meetings.rows, rows)
    this.set({ meetings: { ...meetings, rows, ...(reread && { state: "ready" }) } })
    if (reread) this.sources?.loadMeetings(true)
  }

  permission(access: Settings["contacts_access"]) {
    if (access === "off") {
      if (this.state.status === "ready" || this.state.mac.length) this.receive({ type: "contacts.revoked" })
      if (this.state.status === "denied") this.set({ status: "off" })
    } else if (access && access !== "ready" && (this.request || this.state.status !== "denied")) {
      this.receive({ type: "contacts.revoked" })
    }
  }

  /** Reads Mac Contacts without asking for anything, when macOS already allows it. */
  openMac(allowed?: boolean) {
    const { status } = this.state
    if (allowed && (status === "off" || status === "denied" || (status === "ready" && Date.now() - this.readAt > FRESH_MS))) this.readMac(false)
  }

  answer(message: Inbound) {
    this.sources?.answer(message)
  }

  readMac(ask = this.state.status !== "ready") {
    if (this.request) return
    const id = `contacts-${Date.now()}-${++this.sequence}`
    this.request = id
    const requestAccess = ask
    if (ask || this.state.status !== "denied") this.set({ status: "reading" })
    this.timer = setTimeout(() => this.receive({ type: "contacts.mac", status: "unavailable", id }), 60_000)
    this.send({ type: "contacts.mac", id, requestAccess })
  }

  receive(message: Extract<NodeIn, { type: "contacts.mac" | "contacts.revoked" }>) {
    if (message.type === "contacts.mac" && message.id !== this.request) return
    this.request = undefined
    clearTimeout(this.timer)
    const status = message.type === "contacts.revoked" ? "denied" : message.status
    this.readAt = Date.now()
    this.set({ status, mac: "entries" in message && status === "ready" ? message.entries : [], ...(status !== "ready" && { photos: {}, chats: {} }) })
    if (status !== "ready") this.sources?.drop("photo", "chat")
  }

  /** forget: this home was signed out, so its pins go with it. */
  clear(forget = false) {
    this.changedApps.clear()
    this.refreshing.clear()
    this.retiredMail.clear()
    this.kept.clear()
    this.active = undefined
    this.request = undefined
    clearTimeout(this.timer)
    this.sources?.forget()
    this.known = this.called = undefined
    this.place = start()
    const key = forget && pinsKey()
    try { if (key) localStorage.removeItem(key) } catch { /* private mode */ }
    this.state = { ...empty, pinned: savedPins() }
    this.listeners.forEach(listener => listener())
  }
}
