import type { RemyState } from "@/bridge/client"
import type { CalEvent, ContactWork, Fact, FeedItem, Task } from "@/bridge/types"
import { noteText, noteTitle, type Note } from "@/bridge/notes"
import type { MailRow } from "@/lib/mail"
import { emailKey, fold, phoneKey, values, type Contact } from "./contacts"
import { ago, dayLabel, taskDeadline } from "./format"
import { EMAIL_PATTERN } from "./email"

export interface MailLine { key: string; title: string; snippet?: string; at: number; unread?: boolean; files?: boolean; reply?: boolean; draft?: boolean; thread?: { account: string; thread: string }; feed?: string }
export interface Owed { key: string; app?: string; title: string; note?: string; at?: string; late?: boolean; detail: { kind: "feed" | "task"; id: string } }
export interface Mention { key: string; title: string; text: string; at: number; note?: string; fact?: string }

export const letterOf = (person: Contact) => (person.sort[0] === "0" ? String.fromCodePoint(person.sort.codePointAt(1)!).toUpperCase() : "#")

export const byName = (people: Contact[]) => [...people].sort((a, b) => (a.sort < b.sort ? -1 : a.sort > b.sort ? 1 : 0))

/** How many different people start with each first name, so a note that says only "Priya" is hers alone or nobody's. */
export function firstNames(people: Contact[]) {
  const names = new Map<string, Set<string>>()
  for (const person of people) {
    if (person.company || person.name.includes("@")) continue
    const folded = fold(person.name).trim()
    const first = folded.split(/\s+/)[0]
    names.set(first, (names.get(first) ?? new Set()).add(folded))
  }
  return new Map([...names].map(([first, full]) => [first, full.size]))
}

/** Everyone, looked up the ways the Contacts area needs, worked out once for each directory. */
export interface People { all: Contact[]; recent: Contact[]; byName: Contact[]; byId: Map<string, Contact>; firsts: Map<string, number> }
const indexes = new WeakMap<Contact[], People>()
export function peopleIn(all: Contact[]): People {
  const known = indexes.get(all) ?? { all, recent: all.filter(person => person.last), byName: byName(all), byId: new Map(all.flatMap(person => person.ids.map(id => [id, person]))), firsts: firstNames(all) }
  indexes.set(all, known)
  return known
}

const sameName = (a: string, b?: string) => Boolean(b) && fold(a).replace(/\s+/g, " ").trim() === fold(b!).replace(/\s+/g, " ").trim()

/** Whether this address is theirs. One on several cards goes by the name it was used with, and to all of them when that names nobody. */
export function isTheirs(person: Contact, address?: string, name?: string) {
  if (!address) return false
  const key = address.includes("@") ? emailKey(address) : phoneKey(address)
  if (!person.keys.has(key)) return false
  const holders = person.keys.get(key)
  return !holders || sameName(person.name, name) || !holders.some(holder => sameName(holder.name, name))
}

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const word = (value: string, flags: string) => new RegExp(`(?<![\\p{L}\\p{N}])${escape(value)}(?![\\p{L}\\p{N}])`, flags)

/** First names that are also everyday words, where a capital letter says nothing. */
const everyday = new Set("april art august autumn bill chase dawn drew faith frank grace grant hope joy june mark may page pat ray rich rob rose sue summer will".split(" "))

/** Finds text that names this person: an address, the full name, or the first name when nobody else here has it. */
export function mentions(person: Contact, firsts: Map<string, number>) {
  const emails = person.emails.map(emailKey)
  const plain = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "")
  const name = plain(person.name).trim()
  const first = name.split(/\s+/)[0]
  const tests = name.includes("@") || !/\p{L}{2}/u.test(name) ? [] : [
    ...(name !== first || person.company ? [word(name, "iu")] : []),
    ...(!person.company && first.length > 2 && !everyday.has(first.toLowerCase()) && firsts.get(first.toLowerCase()) === 1 ? [word(first, "u")] : []),
  ]
  return (text: string) => {
    if (!tests.length && !emails.length) return false
    const folded = plain(text)
    const lower = emails.length ? folded.toLowerCase() : ""
    return tests.some(test => test.test(folded)) || emails.some(key => lower.includes(key))
  }
}

/** Gmail's search for everything to or from these addresses. Anything that isn't plainly an address is left out rather than read as search words. */
export function mailQuery(emails: string[]) {
  const safe = values(emails).filter(address => EMAIL_PATTERN.test(address)).slice(0, 8)
  return safe.length ? `{${safe.flatMap(address => [`from:${address}`, `to:${address}`, `cc:${address}`]).join(" ")}}` : ""
}

const isMail = (row: ContactWork) => row.app === "gmail" || row.app === "outlook"
const address = (item: { email?: string; handle?: string }) => item.email ?? (item.handle?.slice(1).includes("@") ? item.handle : undefined)

export const inMail = (person: Contact, row: MailRow) => row.people.some(p => !p.you && isTheirs(person, p.email, p.name))

/** Their conversations, newest first. What Gmail's search found replaces the messages Remy had already seen go by. */
export function mailLines(person: Contact, found: MailRow[] | undefined, seen: MailRow[], feed: FeedItem[]): MailLine[] {
  const threads = (found ?? seen).filter(row => inMail(person, row))
  const lines: MailLine[] = threads.map(row => ({ key: `${row.account}:${row.id}`, title: row.subject, snippet: row.snippet, at: row.at, unread: row.unread, files: row.files, draft: row.draft, reply: row.sort?.reply === "yes", thread: { account: row.account, thread: row.id } }))
  const shown = new Set(threads.flatMap(row => [row.id, ...row.messages]))
  const items = new Map(feed.map(item => [item.id, item]))
  const known: ContactWork[] = [...person.work.filter(isMail), ...feed.filter(item => (item.app === "gmail" || item.app === "outlook") && item.from && isTheirs(person, address(item.from), item.from.name))
    .map(item => ({ app: item.app, id: item.id, title: item.title, at: item.at, name: item.from!.name, handle: "" }))]
  const rows = new Set<string>()
  for (const row of known) {
    if (rows.has(row.id) || seen.some(mail => row.id === `gmail:${mail.account}:${mail.id}`) || (found && row.app === "gmail") || shown.has(row.id.split(":").at(-1)!)) continue
    rows.add(row.id)
    const item = items.get(row.id)
    lines.push({ key: row.id, title: row.title, snippet: item?.snippet, at: row.at, feed: item && row.id })
  }
  return lines.sort((a, b) => b.at - a.at)
}

/** What they are invited to, and what is named after them. */
export function meetingsWith(person: Contact, events: CalEvent[], about: (text: string) => boolean, now: number) {
  const theirs = events.filter(event => event.attendees?.some(p => !p.you && isTheirs(person, p.email, p.name)) || about(event.title))
  return {
    next: theirs.filter(event => event.end > now).sort((a, b) => a.start - b.start),
    past: theirs.filter(event => event.end <= now).sort((a, b) => b.start - a.start),
  }
}

/** What is still open between them: what they need from him, what he promised, what he's waiting for, and his to-dos about them. */
export function owedBetween(person: Contact, { feed, tasks }: Pick<RemyState, "feed" | "tasks">, about: (text: string) => boolean, now: number) {
  const work = new Set(person.work.map(row => row.id))
  const theirs = (from?: { name: string; email?: string; handle?: string }) => Boolean(from) && isTheirs(person, address(from!), from!.name)
  const items = feed.filter(item => !item.bundle && (item.kind !== "reply" || item.reply_expected !== false || item.draft !== undefined || item.saved_reply) && (work.has(item.id) || theirs(item.from)))
    .sort((a, b) => (a.due_at ?? Infinity) - (b.due_at ?? Infinity) || b.at - a.at)
  const open = (tasks?.tasks ?? []).filter((task: Task) => !task.done && (theirs(task.source?.from) || about(`${task.title}\n${task.notes ?? ""}`)))
  const rows = (kept: (kind: FeedItem["kind"]) => boolean): Owed[] => items.filter(item => kept(item.kind)).map(item => ({
    key: item.id, app: item.app, title: item.title, note: item.ask ?? (item.snippet === item.title ? undefined : item.snippet),
    at: item.chip ?? (item.due_at ? dayLabel(item.due_at, now) : ago(item.at, now)), late: item.due_at !== undefined && item.due_at < now, detail: { kind: "feed", id: item.id },
  }))
  return {
    needs: rows(kind => kind !== "promised" && kind !== "waiting"), promised: rows(kind => kind === "promised"), waiting: rows(kind => kind === "waiting"),
    todos: open.sort((a, b) => (a.due ?? Infinity) - (b.due ?? Infinity)).map((task): Owed => {
      const due = taskDeadline(task.due, task.due_all_day, now)
      return { key: task.id, title: task.title, at: due?.label, late: due?.overdue, detail: { kind: "task", id: task.id } }
    }),
  }
}

const texts = new WeakMap<Note, string>()
const textOf = (note: Note) => {
  const kept = texts.get(note) ?? noteText(note.body)
  texts.set(note, kept)
  return kept
}

/** The line of a note that names them, so the row shows what it says about them. */
export function notesAbout(all: Note[], facts: Fact[], about: (text: string) => boolean): Mention[] {
  return [
    ...all.filter(note => !note.trashed && about(`${note.title}\n${textOf(note)}`)).map(note => {
      const title = noteTitle(note)
      const lines = textOf(note).split("\n").map(line => line.replace(/!\[[^\]]*]\([^)]*\)|[#*_`>]|^\s*- \[[ x]\]/g, "").trim()).filter(line => line && line !== title)
      return { key: note.id, title, text: lines.find(about) ?? lines[0] ?? "", at: note.editedAt, note: note.id }
    }),
    ...facts.filter(fact => about(fact.text)).map(fact => ({ key: fact.id, title: fact.text, text: "", at: fact.at, fact: fact.id })),
  ].sort((a, b) => b.at - a.at)
}
