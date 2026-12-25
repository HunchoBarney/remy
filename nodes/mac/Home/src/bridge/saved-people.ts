import { mailFinder } from "@/lib/contact-mail"
import { emailKey, fold, savedId, sortKey, type Contact } from "@/lib/contacts"
import type { RemyClient } from "./client"
import { clearing, homeKey, PEOPLE_KEY, SNAPSHOT_MAX_AGE_MS } from "./snapshot"

/** One person as People last drew them. `at` is when a source last had them, never when this was written. */
interface SavedPerson { id: string; name: string; emails: string[]; at: number; recent?: true }
interface Saved { v: 1; key: string; people: SavedPerson[] }
/** Which sources have said everything they have, so whoever they left out is gone. */
interface Heard { mac: boolean; saved: boolean; mail: boolean }

export interface Shown {
  /** Everyone known now, and whoever was saved and hasn't been read again yet. */
  people: Contact[]
  recent: Contact[]
  /** The saved ones no source has answered for yet. They can be looked at and nothing else. */
  pending: ReadonlySet<Contact>
  /** Everything People is made of has answered since it opened, so the order is today's and no longer the saved one. */
  settled: boolean
}

const SAVE_MS = 1000
/** The saved Home shares the page's few megabytes of storage. */
const MOST = 5000
const MAC = "mac:"
const isCard = (id: string) => id.startsWith(MAC) || id.startsWith(savedId(""))
const current = (person: SavedPerson, now: number) => now - person.at <= SNAPSHOT_MAX_AGE_MS && person.at <= now + 60_000

/** The people saved for this home, without those too old to show. A copy under another key, or none, is deleted, and so is whoever expired. */
function readPeople(key: string | null, now: number): SavedPerson[] {
  try {
    const raw = localStorage.getItem(PEOPLE_KEY)
    if (!raw) return []
    const saved = JSON.parse(raw) as Saved
    if (!key || saved.v !== 1 || saved.key !== key) throw new Error()
    const people = saved.people.filter(person => current(person, now))
    if (people.length < saved.people.length) writePeople(key, people)
    return people
  } catch {
    writePeople(null, [])
    return []
  }
}

/** With nobody to keep, or no room for them, no older copy stays either. */
function writePeople(key: string | null, people: SavedPerson[]) {
  try {
    if (key && people.length) return localStorage.setItem(PEOPLE_KEY, JSON.stringify({ v: 1, key, people: people.slice(0, MOST) } satisfies Saved))
  } catch { /* full */ }
  try { localStorage.removeItem(PEOPLE_KEY) } catch { /* private mode */ }
}

const connected = (client: RemyClient, ...slugs: string[]) => client.state.apps.some(app => slugs.includes(app.slug) && app.status === "connected")

function heard(client: RemyClient): Heard {
  const { reading, partial, errors, settings, loaded } = client.state
  const { mac, status, saved, work, meetings, sent } = client.contacts.snapshot()
  return {
    mac: status === "ready" || status === "denied" || (status === "reading" && mac.length > 0) || (status === "off" && settings !== null && !settings.contacts),
    saved: saved !== undefined,
    // Mail only counts for apps that are known to be connected.
    mail: loaded.apps && Array.isArray(work) && !reading.length && !partial.length && !errors["load-feed"]
      && (!connected(client, "googlecalendar", "outlook") || meetings?.state === "ready") && (!mailFinder(client) || sent?.state === "ready"),
  }
}

/** Whether everything People is made of has answered, or failed to. */
function allRead(client: RemyClient) {
  const { reading, errors, settings, connection, loaded, stale, features } = client.state
  const { status, saved, work, meetings, sent } = client.contacts.snapshot()
  const done = (read?: { state: string }) => read !== undefined && read.state !== "loading"
  return connection === "online" && loaded.apps && stale.apps === undefined && settings !== null
    && (Boolean(errors["load-feed"]) || (work !== undefined && !reading.length))
    && (!connected(client, "googlecalendar", "outlook") || done(meetings))
    && (!mailFinder(client) || done(sent))
    && !(settings.contacts && (status === "off" || status === "reading"))
    && (!features.includes("core.contacts") || saved !== undefined)
}

/** Someone as he was saved, with what is already known of him from elsewhere. */
function asContact({ id, name, emails }: SavedPerson, known?: Contact): Contact {
  return {
    id, ids: [id, ...known?.ids ?? []], name, emails, organization: "", title: "", company: false, mac: false, phones: [], labels: {},
    keys: new Map(emails.map(email => [emailKey(email), undefined])), work: known?.work ?? [], last: known?.last, apps: known?.apps ?? [],
    subtitle: emails.find(email => email !== name) ?? "", search: fold([name, ...emails, known?.search ?? ""].join("\n")), sort: sortKey(name),
  }
}

/**
 * Who is known now with who was saved. A saved person takes on the live one's details in the place he had, until
 * everything has answered and the list takes its own order once. A saved card whose address turned up in mail before the
 * card did keeps its name, so the row doesn't change twice.
 */
function merge(live: Contact[], rows: SavedPerson[], heard: Heard, settled: boolean) {
  const byId = new Map<string, Contact>(), byEmail = new Map<string, Contact>()
  for (const person of live) {
    for (const id of person.ids) byId.set(id, person)
    for (const email of person.emails) if (!byEmail.has(emailKey(email))) byEmail.set(emailKey(email), person)
  }
  const found = new Map<SavedPerson, Contact>(), taken = new Set<Contact>()
  const take = (row: SavedPerson, person?: Contact) => {
    if (!person || found.has(row) || taken.has(person)) return
    found.set(row, person)
    taken.add(person)
  }
  for (const row of rows) if (byId.get(row.id)?.ids[0] === row.id) take(row, byId.get(row.id))
  for (const row of rows) take(row, byId.get(row.id))
  for (const row of rows) if (!byId.has(row.id)) for (const email of row.emails) take(row, byEmail.get(emailKey(email)))

  const held: Contact[] = [], recent = new Set<Contact>(), pending = new Map<Contact, SavedPerson>(), as = new Map<Contact, Contact>()
  for (const row of rows) {
    const match = found.get(row)
    const answered = byId.has(row.id) || heard[!isCard(row.id) ? "mail" : row.id.startsWith(MAC) ? "mac" : "saved"]
    if (answered && !match) continue
    const person = answered ? match! : asContact(row, match)
    if (!answered) pending.set(person, row)
    if (match) as.set(match, person)
    if (row.recent && (!answered || !settled)) recent.add(person)
    held.push(person)
  }
  const shown = live.map(person => as.get(person) ?? person)
  const known = new Set(settled ? shown : held)
  const people = settled ? [...shown, ...held.filter(person => !known.has(person))] : [...held, ...shown.filter(person => !known.has(person))]
  return { people, recent: people.filter(person => person.last || recent.has(person)), pending }
}

/** Names and addresses of everyone in People, kept on this Mac for up to three days so it opens already filled in. */
class SavedPeople {
  private rows: SavedPerson[]
  private shown: Shown
  private listeners = new Set<() => void>()
  private from: unknown[] = []
  private saving?: ReturnType<typeof setTimeout>
  private expiring?: ReturnType<typeof setTimeout>
  /** When meetings and sent mail were last read whole; what they hold while they are read again is from then. */
  private readAt: { meetings?: number; sent?: number } = {}
  private client: RemyClient
  /** Whose people these are. Once he signs out, nothing more is kept until the page opens again, like the saved Home. */
  private key = homeKey()

  constructor(client: RemyClient) {
    this.client = client
    this.rows = readPeople(this.key, Date.now())
    this.shown = { people: [], recent: [], pending: new Set(), settled: !this.rows.length }
    this.update()
    client.subscribe(this.check)
    client.contacts.subscribe(this.check)
    clearing.add(() => {
      clearTimeout(this.saving)
      this.saving = undefined
      this.key &&= homeKey()
      this.rows = []
      this.shown = { ...this.shown, settled: true }
      this.update()
    })
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  snapshot = () => this.shown

  private check = () => {
    const { apps, reading, partial, errors, settings, connection, loaded, stale, features } = this.client.state
    const from = [this.client.contacts.snapshot(), apps, reading, partial, errors, settings, connection, loaded, stale, features]
    if (from.some((part, i) => part !== this.from[i])) this.update(from)
  }

  private update(from: unknown[] = []) {
    this.from = from
    const now = Date.now()
    const { contacts, state } = this.client
    const { meetings, sent } = contacts.snapshot()
    if (meetings?.state === "ready") this.readAt.meetings = meetings.at
    if (sent?.state === "ready") this.readAt.sent = sent.at
    const settled = this.shown.settled || allRead(this.client)
    const { people, recent, pending } = merge(contacts.people(state.apps).named, this.rows.filter(row => current(row, now)), heard(this.client), settled)
    this.shown = { people, recent, pending: new Set(pending.keys()), settled }
    this.keep(people, new Set(recent), pending, now)
    this.listeners.forEach(listener => listener())
  }

  /** When a source last had this person, or undefined when that can't be said. */
  private seenAt() {
    const { contacts } = this.client
    const work = new Set(contacts.snapshot().work)
    const { meetings, sent } = this.readAt
    const read = Math.min(meetings ?? Infinity, sent ?? Infinity)
    return (person: Contact) => {
      const at = Math.max(person.mac ? contacts.readAt : 0, person.saved ? contacts.savedAt : 0, person.work.some(row => work.has(row)) ? contacts.workAt : person.work.length && read < Infinity ? read : 0)
      return at || undefined
    }
  }

  private keep(people: Contact[], recent: Set<Contact>, pending: Map<Contact, SavedPerson>, now: number) {
    const seenAt = this.seenAt(), before = new Map(this.rows.map(row => [row.id, row]))
    this.rows = people.flatMap(person => {
      const row = pending.get(person)
      if (row) return row
      const { ids: [id], name, emails, phones } = person
      // A number is no name or address he agreed to keep, and someone known only in a chat app has neither.
      if (phones.includes(name) || !(isCard(id) || id.startsWith("email:"))) return []
      const next: SavedPerson = { id, name, emails, at: seenAt(person) ?? before.get(id)?.at ?? 0, ...(recent.has(person) && { recent: true as const }) }
      return current(next, now) ? next : []
    })
    clearTimeout(this.expiring)
    if (this.rows.length) this.expiring = setTimeout(() => this.update(), Math.max(0, this.rows.reduce((least, row) => Math.min(least, row.at), now) + SNAPSHOT_MAX_AGE_MS - now) + 1000)
    const kept = new Set(this.rows.map(row => row.id))
    if ([...before.keys()].some(id => !kept.has(id))) this.save()
    else this.saving ??= setTimeout(this.save, SAVE_MS)
  }

  private save = () => {
    clearTimeout(this.saving)
    this.saving = undefined
    writePeople(this.key, this.rows)
  }
}

const all = new WeakMap<RemyClient, SavedPeople>()
export function savedPeople(client: RemyClient) {
  const saved = all.get(client) ?? new SavedPeople(client)
  all.set(client, saved)
  return saved
}
