import type { MailRow } from "@/lib/mail"
import type { CalEvent, CalendarSource, ConnectedApp, ContactWork, MacContact } from "@/bridge/types"
import type { SavedContact } from "@/work/model"
import { EMAIL_PATTERN } from "./email"

/** Something with a person in it. `crowd`: too many people to say he knows them, so it only adds to people already here. */
export type Sighting = ContactWork & { crowd?: true }
export interface Holder { id: string; name: string }

export interface Contact {
  id: string
  /** Every id this person answers to, so a selection or a pin outlives a card arriving or leaving. */
  ids: string[]
  name: string
  organization: string
  title: string
  company: boolean
  mac: boolean
  /** The contact he saved in Remy, when this is one. */
  saved?: SavedContact
  emails: string[]
  phones: string[]
  labels: Record<string, string>
  /** This person's addresses, folded, and for one that is on several cards, everyone who has it. */
  keys: Map<string, Holder[] | undefined>
  /** For an address of its own because several cards have it: those cards. */
  cards?: Holder[]
  work: ContactWork[]
  /** The newest thing between them that has already happened. */
  last?: ContactWork
  apps: string[]
  subtitle: string
  search: string
  sort: string
}

const mailboxes = ["gmail", "outlook", "googlecalendar"]
/** Apps whose handle is a phone number. */
const numbered = ["messages", "phone"]
/** The most people a conversation or meeting has while it still says he knows each of them. */
const CROWD = 8

export const emailKey = (value: string) => value.trim().toLowerCase()
/** The id of someone he saved in Remy, among everyone's. */
export const savedId = (contact: string) => "saved:" + contact
export const fold = (value: string) => value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()
export const values = (items: string[]) => [...new Set(items.map(item => item.trim()).filter(Boolean))]

/** A number's digits with its country code, as the Mac compares them: one without a code counts only as a ten-digit North American one. */
export function phoneKey(value: string) {
  const main = value.split(/\s*(?:;|,|x|ext)/i)[0].trim()
  const digits = main.replace(/\D/g, "")
  if (main.startsWith("+") || (digits.length === 11 && digits.startsWith("1"))) return "+" + digits
  return digits.length === 10 ? "+1" + digits : digits
}

/** One entry per number, however many ways a card writes it. */
function numbers(items: string[]) {
  const seen = new Set<string>()
  return values(items).filter(item => {
    const key = phoneKey(item) || item
    return !seen.has(key) && seen.add(key)
  })
}

export const observedAt = new WeakMap<MailRow | CalEvent | Sighting, number>()

function sighting(source: MailRow | CalEvent, row: Sighting) {
  const at = observedAt.get(source)
  if (at !== undefined) observedAt.set(row, at)
  return row
}

export function mailWork(rows: MailRow[]): Sighting[] {
  return rows.flatMap(row => {
    const people = row.people.filter(p => !p.you && EMAIL_PATTERN.test(p.email.trim()))
    return people.map(p => sighting(row, { app: "gmail", handle: p.email, name: p.name, id: `gmail:${row.account}:${row.id}`, title: row.subject, at: row.at, ...(people.length > CROWD && { crowd: true as const }) }))
  })
}

export function meetingWork(events: CalEvent[], calendars: CalendarSource[]): Sighting[] {
  const sources = new Map(calendars.map(calendar => [calendar.id, calendar.source]))
  return events.flatMap(event => {
    const people = (event.attendees ?? []).filter(p => !p.you && p.email && EMAIL_PATTERN.test(p.email.trim()))
    return people.map(p => sighting(event, { app: sources.get(event.calendar) ?? "googlecalendar", handle: p.email!, name: p.name, id: event.id, title: event.title, at: event.start, ...(people.length > CROWD && { crowd: true as const }) }))
  })
}

/** Names that many senders share, so two addresses with one of them aren't one person. */
const role = /\b(support|team|service|services|sales|billing|accounts?|payable|notifications?|newsletter|customer|care|help|desk|info|admin|office|news|alerts?|store|marketing|no.?reply)\b/

/**
 * Whom someone with no card is, going by a full name: the one card with it, or whoever else has it. Nobody when it could
 * be two people, which two accounts in one app are.
 */
function namesake(person: Contact, people: Contact[]) {
  const others = people.filter(other => other !== person && !other.cards)
  // He said which addresses and accounts are that person's, so a name adds none.
  if (others.some(other => other.saved)) return
  const cards = others.filter(other => other.mac)
  if (!person.emails.length && !person.phones.length) {
    const app = person.id.slice(0, person.id.indexOf(":") + 1)
    if (others.some(other => other.ids.some(id => id.startsWith(app)))) return
    const met = others.filter(other => other.work.length)
    if (cards.length > 1) return met.length === 1 ? met[0] : undefined
  } else if (cards.length > 1) return
  const found = cards[0] ?? others.find(other => other.emails.length || other.phones.length) ?? others[0]
  return found?.company ? undefined : found
}

/**
 * Everyone, joined by address and by number, and then by full name where that can only be one person. Two cards stay two
 * people. An address on two cards belongs to neither for certain, so what it did stays a person of its own. One he saved
 * in Remy is a card too, joined by what is on it and never by name.
 */
export function directory(mac: MacContact[], work: Sighting[], apps: ConnectedApp[], now = Infinity, saved: SavedContact[] = []) {
  const active = new Map(apps.filter(app => app.status === "connected").map(app => [app.slug, app.name]))
  const own = new Set(apps.flatMap(app => [app.account, ...app.accounts?.map(account => account.account) ?? []]).map(address => emailKey(address ?? "")))
  const people = new Map<string, Contact>()
  const byKey = new Map<string, Contact[]>()
  const add = (id: string, fields: Partial<Contact> & { name: string }) => {
    const person: Contact = { id, ids: [id], organization: "", title: "", company: false, mac: false, emails: [], phones: [], labels: {}, keys: new Map(), work: [], apps: [], subtitle: "", search: "", sort: "", ...fields }
    people.set(id, person)
    return person
  }
  const hold = (person: Contact) => {
    for (const key of new Set([...person.emails.map(emailKey), ...person.phones.map(phoneKey)])) byKey.set(key, [...byKey.get(key) ?? [], person])
  }
  for (const entry of mac) {
    const id = "mac:" + entry.id
    const emails = values(entry.emails)
    const phones = numbers(entry.phones)
    const organization = entry.organization.trim()
    const name = entry.name.trim() || organization || emails[0] || phones[0]
    if (!name || !entry.id || people.has(id)) continue
    hold(add(id, { name, organization, title: entry.title?.trim() ?? "", company: name === organization, mac: true, phones, emails, labels: entry.labels ?? {} }))
  }
  const byAccount = new Map<string, Contact[]>()
  for (const card of saved) {
    const emails = values(card.emails.map(email => email.value))
    const phones = numbers(card.phones.map(phone => phone.value))
    const organization = card.company ?? ""
    const name = card.name || organization || emails[0] || phones[0]
    const labels = Object.fromEntries([...card.emails, ...card.phones].flatMap(({ value, label }) => label ? [[value, label]] : []))
    const person = add(savedId(card.id), { name, organization, title: card.title ?? "", company: name === organization, saved: card, phones, emails, labels })
    hold(person)
    for (const account of card.accounts ?? []) byAccount.set(account, [...byAccount.get(account) ?? [], person])
  }
  for (const [key, holders] of byKey) {
    for (const person of holders) person.keys.set(key, holders.length > 1 ? holders : undefined)
    if (holders.length === 1 && key.includes("@")) holders[0].ids.push("email:" + key)
  }
  const seen = new Set<string>()
  for (const row of [...work.filter(row => !row.crowd), ...work.filter(row => row.crowd)]) {
    const mailbox = mailboxes.includes(row.app)
    const number = numbered.includes(row.app)
    if (!active.has(row.app) && !number) continue
    const key = mailbox ? emailKey(row.handle) : number ? phoneKey(row.handle) : row.handle
    if (mailbox && own.has(key)) continue
    const id = mailbox ? "email:" + key : number ? "phone:" + key : `${row.app}:${key}`
    const holders = mailbox || number ? byKey.get(key) : byAccount.get(id)
    let person = holders?.length === 1 ? holders[0] : people.get(id)
    if (!person) {
      if (row.crowd) continue
      person = add(id, { name: row.name || row.handle, emails: mailbox ? [row.handle.trim()] : [], phones: number ? [row.handle.trim()] : [], cards: holders })
      if (mailbox || number) person.keys.set(key, undefined)
    }
    const once = `${person.ids[0]} ${row.app} ${row.id}`
    if (seen.has(once)) continue
    seen.add(once)
    if (!person.work.length) person.id = id
    if (!person.ids.includes(id)) person.ids.push(id)
    if (!person.mac && !person.saved && person.name === person.emails[0] && row.name && !row.name.includes("@")) person.name = row.name
    person.work.push(row)
  }
  const named = new Map<string, Contact[]>()
  for (const person of people.values()) {
    const name = fold(person.name).trim().replace(/\s+/g, " ")
    if (name.includes(" ") && !name.includes("@") && !role.test(name)) named.set(name, [...named.get(name) ?? [], person])
  }
  for (const same of named.values()) for (const person of [...same]) {
    const other = person.mac || person.saved || person.cards ? undefined : namesake(person, same)
    if (!other) continue
    other.ids.push(...person.ids)
    other.emails.push(...person.emails)
    other.phones.push(...person.phones)
    for (const [key, holders] of person.keys) other.keys.set(key, holders)
    other.work.push(...person.work)
    same.splice(same.indexOf(person), 1)
    people.delete(person.ids[0])
  }
  for (const person of people.values()) {
    person.work.sort((a, b) => b.at - a.at)
    person.last = person.work.find(row => row.at <= now)
    person.apps = [...new Set([...(person.mac ? ["mac"] : person.saved ? ["remy"] : []), ...person.work.map(row => row.app)])]
    const first = person.work[0]
    person.subtitle = [person.organization, person.emails[0], person.phones[0], first && active.get(first.app), person.saved ? "Remy" : "Mac Contacts"]
      .find(value => value && value !== person.name) ?? ""
    person.search = fold([person.name, person.organization, person.title, person.saved?.address ?? "", person.saved?.notes ?? "", ...person.emails, ...person.phones,
      ...person.phones.map(phone => phone.replace(/\D/g, "")), ...person.work.flatMap(row => [row.name, row.handle])].join("\n"))
    person.sort = sortKey(person.name)
  }
  return [...people.values()].sort(newestFirst)
}

/** Newest heard from first, then by name. */
const newestFirst = (a: Contact, b: Contact) => (b.last?.at ?? 0) - (a.last?.at ?? 0) || (a.sort < b.sort ? -1 : a.sort > b.sort ? 1 : 0)

const alike = (name: string) => fold(name).replace(/\s+/g, " ").trim()

/**
 * The one name each address goes by: what the cards it's on call it, and with no card, what mail, meetings and Remy do.
 * An address called two names has none.
 */
export function addressNames(mac: Pick<MacContact, "name" | "organization" | "emails">[], rows: Pick<ContactWork, "handle" | "name">[]) {
  const collect = (all: Map<string, Map<string, string>>, address: string, name: string) => {
    const key = emailKey(address)
    const known = all.get(key) ?? new Map<string, string>()
    all.set(key, known.set(alike(name), name))
  }
  const cards = new Map<string, Map<string, string>>()
  for (const entry of mac) {
    const name = entry.name.trim() || entry.organization.trim()
    if (name && !name.includes("@")) for (const address of entry.emails) collect(cards, address, name)
  }
  const called = new Map<string, Map<string, string>>()
  for (const row of rows) if (row.name.trim() && !row.name.includes("@")) collect(called, row.handle, row.name.trim())
  return new Map([...new Map([...called, ...cards])].flatMap(([key, known]) => {
    const [name, other] = known.values()
    return name && other === undefined ? [[key, name] as const] : []
  }))
}

/** Someone as he saved them in Remy, for showing. Whoever he answers, and what a message itself says, stay as they came. */
export function asSaved<T extends { name: string; email?: string; handle?: string; id?: string; you?: boolean }>(person: T, names: Map<string, string>): T {
  const name = person.you ? undefined : names.get(emailKey(person.email ?? person.handle ?? person.id ?? ""))
  return name ? { ...person, name } : person
}

/** Where a name sorts: letters first, then everything else. */
export const sortKey = (name: string) => (/^[\p{L}]/u.test(fold(name)) ? "0" : "1") + fold(name)

/** Someone known only by an address, going by `name`. */
export const named = (person: Contact, name: string): Contact => ({ ...person, name, subtitle: person.name, search: fold(name) + "\n" + person.search, sort: sortKey(name) })

/**
 * The directory as People shows it: someone known only by an address goes by its name. It is for looking. Recipients and
 * approvals read the directory itself.
 */
export function namedPeople(people: Contact[], names: Map<string, string>): Contact[] {
  return people.map(person => {
    const name = !person.mac && !person.saved && person.name === person.emails[0] ? names.get(emailKey(person.name)) : undefined
    return name ? named(person, name) : person
  }).sort(newestFirst)
}

/** Guests a calendar gives only by address, named as Remy knows that address. */
export function nameGuests<T extends { name: string; email?: string }>(guests: T[], names: Map<string, string>): T[] {
  return guests.map(guest => {
    const key = emailKey(guest.email ?? "")
    const name = emailKey(guest.name) === key ? names.get(key) : undefined
    return name ? { ...guest, name } : guest
  })
}

/** Whoever matches every word, names that start with it first, each group in the order it came. */
export function findContacts(people: Contact[], query: string) {
  const text = fold(query.trim())
  if (!text) return people
  const terms = /^[\d\s()+.-]+$/.test(text) && /\d/.test(text) ? [text.replace(/\D/g, "")] : text.split(/\s+/)
  const groups: Contact[][] = [[], [], []]
  for (const person of people) {
    if (!terms.every(term => person.search.includes(term))) continue
    const name = person.sort.slice(1)
    groups[name.startsWith(text) ? 0 : name.includes(" " + terms[0]) ? 1 : 2].push(person)
  }
  return groups.flat()
}
