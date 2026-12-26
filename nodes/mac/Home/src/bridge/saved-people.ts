import { mailFinder } from "@/lib/contact-mail"
import { emailKey, fold, named, savedId, sortKey, type Contact } from "@/lib/contacts"
import { byName } from "@/lib/person"
import type { RemyClient } from "./client"
import { mark } from "./contacts"
import { clearing, homeKey, PEOPLE_KEY, SNAPSHOT_MAX_AGE_MS } from "./snapshot"

/** One person as People last drew them. `at` is when a source last had them, never when this was written. */
interface SavedPerson { id: string; name: string; emails: string[]; at: number; recent?: true }
interface Saved { v: 2; key: string; people: SavedPerson[] }
/** Which sources have said everything they have, so whoever they left out is gone. */
interface Heard { mac: boolean; saved: boolean; mail: boolean }

export interface Shown {
  /** Everyone known now, and whoever was saved and hasn't been read again yet. */
  people: Contact[]
  recent: Contact[]
  /** While `held`, everyone by name with his pins first, as they were when he opened it. */
  byName?: Contact[]
  /** The saved ones no source has answered for yet. They can be looked at and nothing else. */
  pending: ReadonlySet<Contact>
  /** Still in the order he left them in, with anyone new at the end, so no row moves while he looks at it. */
  held: boolean
}

const SAVE_MS = 1000
/** The saved Home shares the page's few megabytes of storage. */
const MOST = 5000
const MAC = "mac:"
const isCard = (id: string) => id.startsWith(MAC) || id.startsWith(savedId(""))
const current = (person: SavedPerson, now: number) => now - person.at < SNAPSHOT_MAX_AGE_MS && person.at <= now

/** How long until the first of them is too old to keep. */
const untilOld = (people: SavedPerson[], now: number) => Math.max(0, people.reduce((least, person) => Math.min(least, person.at), now) + SNAPSHOT_MAX_AGE_MS - now)

/** The people saved for this home, without those too old to show. A copy under another key, or none, is deleted, and so is whoever expired. */
function readPeople(key: string | null, now: number): SavedPerson[] {
  try {
    const raw = localStorage.getItem(PEOPLE_KEY)
    if (!raw) return []
    const saved = JSON.parse(raw) as Saved
    if (!key || saved.v !== 2 || saved.key !== key) throw new Error()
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
    if (key && people.length) return localStorage.setItem(PEOPLE_KEY, JSON.stringify({ v: 2, key, people: people.slice(0, MOST) } satisfies Saved))
  } catch { /* full */ }
  try { localStorage.removeItem(PEOPLE_KEY) } catch { /* private mode */ }
}

/** Deletes whoever gets too old, also when he never opens People. */
export function expirePeople() {
  const now = Date.now(), people = readPeople(homeKey(), now)
  if (people.length) setTimeout(expirePeople, untilOld(people, now))
}

const connected = (client: RemyClient, ...slugs: string[]) => client.state.apps.some(app => slugs.includes(app.slug) && app.status === "connected")

function heard(client: RemyClient): Heard {
  const { connection, errors, settings, loaded } = client.state
  const { mac, status, saved, work, meetings, sent } = client.contacts.snapshot()
  return {
    mac: status === "ready" || status === "denied" || (status === "reading" && mac.length > 0) || (status === "off" && settings !== null && !settings.contacts),
    saved: saved !== undefined,
    // Mail only counts for apps that are known to be connected, and offline nobody can say whether sent mail is still to come.
    mail: connection === "online" && loaded.apps && Array.isArray(work) && client.contacts.whole && !errors["load-feed"]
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
 * Who is known now with who was saved. While `hold`, whoever was in Recent stays there.
 * A saved name stays until what named him has answered: a card's address can turn up in mail first, and a calendar can
 * give only the address of someone mail names. `kept` is who still goes by the saved name, and `was` who each one was saved as.
 */
function merge(live: Contact[], rows: SavedPerson[], heard: Heard, hold: boolean) {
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

  const was = new Map<Contact, SavedPerson>(), recent = new Set<Contact>(), pending = new Set<Contact>(), kept = new Map<Contact, SavedPerson>(), as = new Map<Contact, Contact>()
  for (const row of rows) {
    const match = found.get(row)
    const answered = byId.has(row.id) || heard[!isCard(row.id) ? "mail" : row.id.startsWith(MAC) ? "mac" : "saved"]
    if (answered && !match) continue
    const unnamed = answered && !isCard(row.id) && !heard.mail && match!.name === match!.emails[0] && row.name !== match!.name
    const person = !answered ? asContact(row, match) : unnamed ? named(match!, row.name) : match!
    if (!answered) pending.add(person)
    if (!answered || unnamed) kept.set(person, row)
    if (match) as.set(match, person)
    if (row.recent && (!answered || hold)) recent.add(person)
    was.set(person, row)
  }
  const shown = live.map(person => as.get(person) ?? person)
  const known = new Set(shown)
  const people = [...shown, ...[...was.keys()].filter(person => !known.has(person))]
  return { people, recent: people.filter(person => person.last || recent.has(person)), pending, kept, was }
}

/** The order People was in, as ids. */
interface Order { people: string[]; recent: string[]; byName: string[] }

/** `people` in the places they had, with anyone new at the end. */
function inPlace(ids: string[], people: Contact[], was: Map<Contact, SavedPerson>) {
  const byId = new Map(people.map(person => [person.ids[0], person]))
  for (const person of people) if (was.has(person)) byId.set(was.get(person)!.id, person)
  return [...new Set([...ids.flatMap(id => byId.get(id) ?? []), ...people])]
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
  private looking = 0
  private order: Order
  /** The apps and accounts he had. */
  private had: string[] = []
  private client: RemyClient
  /** Whose people these are. Once he signs out, nothing more is kept until the page opens again, like the saved Home. */
  private key = homeKey()

  constructor(client: RemyClient) {
    this.client = client
    this.rows = readPeople(this.key, Date.now())
    const pins = new Set(client.contacts.snapshot().pinned)
    const names = this.rows.map(({ id, name, recent }) => ({ id, recent, pin: pins.size > 0 && pins.has(mark(id)), sort: sortKey(name) }))
    this.order = {
      people: names.map(row => row.id),
      recent: names.flatMap(row => row.recent ? row.id : []),
      byName: names.sort((a, b) => Number(b.pin) - Number(a.pin) || (a.sort < b.sort ? -1 : a.sort > b.sort ? 1 : 0)).map(row => row.id),
    }
    this.shown = { people: [], recent: [], pending: new Set(), held: this.rows.length > 0 }
    this.update()
    client.subscribe(this.check)
    client.contacts.subscribe(this.check)
    clearing.add(() => {
      clearTimeout(this.saving)
      this.saving = undefined
      this.key &&= homeKey()
      this.rows = []
      this.shown = { ...this.shown, held: false }
      this.update()
    })
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  snapshot = () => this.shown

  /** He has People in front of him until the returned function runs, so nothing he sees changes places. */
  look = () => {
    this.looking++
    window.addEventListener("blur", this.settle)
    return () => {
      if (!--this.looking) window.removeEventListener("blur", this.settle)
      this.settle()
    }
  }

  /** He looks at something else, so the list can take today's order once everything has answered. */
  settle = () => {
    if (!this.shown.held || !allRead(this.client)) return
    this.shown = { ...this.shown, held: false }
    this.update()
  }

  private check = () => {
    const { apps, reading, errors, settings, connection, loaded, stale, features } = this.client.state
    const { status, saved, work, meetings, sent } = this.client.contacts.snapshot()
    const from = [this.client.contacts.people(apps), status, saved, work, meetings, sent, apps, reading, errors, settings, connection, loaded, stale, features]
    if (from.some((part, i) => part !== this.from[i])) this.update(from)
  }

  private update(from: unknown[] = []) {
    this.from = from
    const now = Date.now()
    const { contacts, state } = this.client
    const { meetings, sent } = contacts.snapshot()
    if (meetings?.state === "ready") this.readAt.meetings = meetings.at
    if (sent?.state === "ready") this.readAt.sent = sent.at
    const held = this.shown.held && (this.looking > 0 || !allRead(this.client))
    const has = state.apps.flatMap(app => [app.slug, ...app.accounts?.map(account => account.key) ?? []])
    const answered = heard(this.client)
    // Which app named someone isn't saved, so when one is gone, so is everyone only an app can name, until they are read again.
    if (this.had.some(key => !has.includes(key))) answered.mail = true
    this.had = has
    const { pending, kept, was, ...live } = merge(contacts.people(state.apps).named, this.rows.filter(row => current(row, now)), answered, held)
    this.shown = held ? { ...this.inOrder(live.people, live.recent, was), pending, held } : { ...live, pending, held }
    this.keep(this.shown.people, new Set(this.shown.recent), kept, now)
    this.listeners.forEach(listener => listener())
  }

  private inOrder(people: Contact[], recent: Contact[], was: Map<Contact, SavedPerson>) {
    const shown = { people: inPlace(this.order.people, people, was), recent: inPlace(this.order.recent, recent, was), byName: inPlace(this.order.byName, byName(people), was) }
    const ids = (list: Contact[]) => list.map(person => person.ids[0])
    this.order = { people: ids(shown.people), recent: ids(shown.recent), byName: ids(shown.byName) }
    return shown
  }

  private seenAt() {
    const { contacts } = this.client
    const work = new Set(contacts.snapshot().work)
    const { meetings, sent } = this.readAt
    const read = Math.min(meetings ?? Infinity, sent ?? Infinity)
    return (person: Contact, previous?: SavedPerson) => {
      const from = person.work.map(row => work.has(row) ? contacts.workAt.get(row.app) : Number.isFinite(read) ? read : undefined)
      if (person.mac) from.push(contacts.readAt)
      if (person.saved) from.push(contacts.savedAt)
      return Math.min(...from.map(at => at ?? previous?.at ?? 0))
    }
  }

  private keep(people: Contact[], recent: Set<Contact>, saved: Map<Contact, SavedPerson>, now: number) {
    const seenAt = this.seenAt(), before = new Map(this.rows.map(row => [row.id, row]))
    const sources = new Map(this.client.contacts.people(this.client.state.apps).all.map(person => [person.ids[0], person]))
    this.rows = people.flatMap(person => {
      const row = saved.get(person)
      if (row) return row
      const { ids: [id], name, emails, phones } = sources.get(person.ids[0]) ?? person
      // A number is no name or address he agreed to keep, and someone known only in a chat app has neither.
      if (phones.includes(name) || !(isCard(id) || id.startsWith("email:"))) return []
      const previous = before.get(id)
      const same = previous?.name === name && emails.every(email => previous.emails.includes(email))
      const next: SavedPerson = { id, name, emails, at: seenAt(person, same ? previous : undefined), ...(recent.has(person) && { recent: true as const }) }
      return current(next, now) ? next : []
    })
    clearTimeout(this.expiring)
    if (this.rows.length) this.expiring = setTimeout(() => this.update(), untilOld(this.rows, now))
    const kept = new Set(this.rows.map(row => row.id))
    // Someone he adds or deletes is written at once, so closing Remy right after can't lose it.
    if ([...before.keys()].some(id => !kept.has(id)) || this.rows.some(({ id }) => isCard(id) && !before.has(id))) this.save()
    else this.saving ??= setTimeout(this.save, SAVE_MS)
  }

  private save = () => {
    clearTimeout(this.saving)
    this.saving = undefined
    const now = Date.now()
    const rows = this.shown.held && allRead(this.client) ? this.ordered() : this.rows
    writePeople(this.key, rows.filter(row => current(row, now)))
  }

  /** In today's order, for next time, while the list on screen still waits to take it. */
  private ordered() {
    const place = new Map(this.client.contacts.people(this.client.state.apps).named.map((person, i) => [person.ids[0], i]))
    return [...this.rows].sort((a, b) => (place.get(a.id) ?? MOST) - (place.get(b.id) ?? MOST))
  }
}

const all = new WeakMap<RemyClient, SavedPeople>()
export function savedPeople(client: RemyClient) {
  const saved = all.get(client) ?? new SavedPeople(client)
  all.set(client, saved)
  return saved
}
