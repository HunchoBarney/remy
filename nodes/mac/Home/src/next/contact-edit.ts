import { emailKey, fold, phoneKey, type Contact } from "@/lib/contacts"
import type { ContactDraft, ContactPatch, ContactSeen, ContactValue, SavedContact } from "@/work/model"

/** The form's fields as he types them. */
export interface Fields {
  name: string
  title: string
  company: string
  phones: { value: string; label?: string }[]
  emails: { value: string; label?: string }[]
  birthday: { month: string; day: string; year: string }
  address: string
  notes: string
  accounts: string[]
  /** A picture he just chose, or the number of the one that is kept. */
  photo?: string | number
}
export type Field = keyof Fields
/** What he changed and hasn't saved, with what each of those fields said when he began on it. */
export interface ContactEdit { set: Partial<Fields>; seen: ContactSeen; /** The first try at adding it, which may have got there, so trying again never adds two. */ sent?: { contact: ContactDraft; key: string } }

export const newContact = { area: "contacts", page: "new" } as const
export const MAX_VALUES = 30
export const MAX_ACCOUNTS = 20
/** The most a name, a job title or a company may take. */
export const MAX_LINE = 200
const ADDRESS = /^[^\s@,;:<>"()[\]\\]+@[^\s@,;:<>"()[\]\\]+\.[^\s@,;:<>"()[\]\\]+$/

export function fieldsOf(card?: Partial<Omit<SavedContact, "id">>): Fields {
  const [, year = "", month = "", day = ""] = /^(\d{4}|-)-(\d\d)-(\d\d)$/.exec(card?.birthday ?? "") ?? []
  return {
    name: card?.name ?? "", title: card?.title ?? "", company: card?.company ?? "", phones: card?.phones ?? [], emails: card?.emails ?? [],
    birthday: { month, day, year: year === "-" ? "" : year }, address: card?.address ?? "", notes: card?.notes ?? "", accounts: card?.accounts ?? [], photo: card?.photo,
  }
}

/** Someone he knows only from mail, a meeting or an app, as a contact to add: exactly the addresses and accounts shown for them. */
export function fieldsFrom(person: Contact): Partial<Fields> {
  const named = person.name !== person.emails[0] && person.name !== person.phones[0]
  return {
    ...(named && { name: person.name.slice(0, MAX_LINE) }), ...(person.title && { title: person.title.slice(0, MAX_LINE) }), ...(person.organization && { company: person.organization.slice(0, MAX_LINE) }),
    phones: person.phones.slice(0, MAX_VALUES).map((value) => ({ value })), emails: person.emails.slice(0, MAX_VALUES).map((value) => ({ value })), accounts: accountsOf(person).slice(0, MAX_ACCOUNTS),
  }
}
export const accountsOf = (person: Contact) => person.ids.filter((id) => !/^(?:email|phone|mac|saved):/.test(id))

const line = (text: string) => text.replace(/\p{Cc}+/gu, " ").trim()
const lines = (text: string) => text.replace(/\r\n?/g, "\n").replace(/[^\P{Cc}\n\t]+/gu, " ").trim()
const list = (rows: Fields["emails"]): ContactValue[] => rows.flatMap(({ value, label }) => (line(value) ? [{ value: line(value), ...(label && { label }) }] : []))

/** The fields as they are kept. An empty one is left out. */
export function draftOf(f: Fields): ContactDraft {
  const { month, day, year } = f.birthday
  return {
    name: line(f.name), title: line(f.title) || undefined, company: line(f.company) || undefined, phones: list(f.phones), emails: list(f.emails),
    birthday: month || day || year ? `${year || "-"}-${month}-${day}` : undefined,
    address: lines(f.address) || undefined, notes: lines(f.notes) || undefined, accounts: f.accounts.length ? f.accounts : undefined,
    photo: typeof f.photo === "string" ? f.photo : undefined,
  }
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
/** One field as kept, with a kept picture by its number. */
const keep = (f: Fields, key: Field) => (key === "photo" ? f.photo : draftOf(f)[key])

/** What saving would change. `clash` holds the fields changed somewhere else since he began on them. */
export function changesOf(edit: ContactEdit, now: SavedContact) {
  const here = fieldsOf(now), next = { ...here, ...edit.set }
  const keys = (Object.keys(edit.set) as Field[]).filter((key) => !same(keep(next, key), keep(here, key)))
  const set = Object.fromEntries(keys.map((key) => [key, key === "name" ? line(next.name) : keep(next, key) ?? null])) as ContactPatch
  // Saving goes over what the form shows him now, which names anything changed since he began.
  const was = Object.fromEntries(keys.map((key) => [key, now[key]])) as ContactSeen
  const clash = keys.filter((key) => !same(keep(here, key), keep(fieldsOf(edit.seen), key)))
  return { set, was, clash, changed: keys.length > 0 }
}

/** What is wrong with a field, by the field or "emails:2". */
export function problems(f: Fields, year: number): Record<string, string> {
  const found: Record<string, string> = {}
  f.emails.forEach(({ value }, i) => { if (line(value) && !ADDRESS.test(line(value))) found["emails:" + i] = "Not an email address" })
  f.phones.forEach(({ value }, i) => { if (line(value) && !/\d/.test(value)) found["phones:" + i] = "Not a phone number" })
  const { month, day, year: typed } = f.birthday
  if (month || day || typed) {
    const at = new Date(Date.UTC(2000, Number(month) - 1, Number(day)))
    if (typed) at.setUTCFullYear(Number(typed), Number(month) - 1, Number(day))
    if (!month || !day) found.birthday = "Needs a month and a day"
    else if (typed && (!/^\d{4}$/.test(typed) || Number(typed) > year || Number(typed) < 1000)) found.birthday = "Not a year"
    else if (at.getUTCMonth() !== Number(month) - 1) found.birthday = "Not a real day"
  }
  return found
}

/** Whether there is enough to keep: a name, a company, an address or a number. */
export const enough = (f: Fields) => { const { name, company, emails, phones } = draftOf(f); return Boolean(name || company || emails!.length || phones!.length) }

const plain = (name: string) => fold(name).replace(/\s+/g, " ").trim()
/** Who is in People already: the cards that have an address or number he typed, by its field, and those with the same name. */
export function already(f: Fields, people: Contact[], self: string | undefined) {
  const { name, emails, phones, accounts } = draftOf(f)
  const others = people.filter((p) => !self || !p.ids.includes(self))
  const card = (p: Contact) => p.mac || Boolean(p.saved)
  const has = (key: string) => others.filter((p) => card(p) && p.keys.has(key))
  const values: Record<string, Contact[]> = {}
  f.emails.forEach(({ value }, i) => { if (line(value)) values["emails:" + i] = has(emailKey(line(value))) })
  f.phones.forEach(({ value }, i) => { if (/\d/.test(value)) values["phones:" + i] = has(phoneKey(line(value))) })
  const shared = new Set(Object.values(values).flat())
  const typed = new Set([...emails!.map((e) => "email:" + emailKey(e.value)), ...phones!.map((p) => "phone:" + phoneKey(p.value)), ...accounts ?? []])
  const named = name ? others.filter((p) => plain(p.name) === plain(name) && !shared.has(p) && (card(p) || !p.ids.every((id) => typed.has(id)))) : []
  return { values, named }
}
