import type { Contact } from "./contacts"
import type { MailRow } from "./mail"

export interface Known { name: string; email: string; count: number }
const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()

/** Everyone he could write to: who's in his contacts and who's in the mail Home has read, never himself. */
export function mailPeople(contacts: Contact[], rows: readonly MailRow[], mine: string[]): Map<string, Known> {
  const people = new Map<string, Known>()
  const own = new Set(mine.map((one) => one.toLowerCase()))
  for (const contact of contacts) for (const email of contact.emails) if (!own.has(email.toLowerCase())) people.set(email.toLowerCase(), { name: contact.name === email ? "" : contact.name, email, count: 2 })
  for (const row of rows) {
    const person = row.sort?.kind === undefined || row.sort.kind === "person"
    for (const one of row.people) {
      const key = one.email.toLowerCase()
      if (!key || one.you || own.has(key)) continue
      const was = people.get(key)
      const by = one.to ? 5 : person ? 1 : 0
      if (was) people.set(key, { ...was, name: was.name || (one.name === one.email ? "" : one.name), count: was.count + by })
      else people.set(key, { name: one.name === one.email ? "" : one.name, email: one.email, count: by })
    }
  }
  return people
}

/** The best few for what he's typing: a name or address that starts with it, then the ones he deals with most. */
export function matchPeople(people: Map<string, Known>, text: string, without: string[], limit = 6): Known[] {
  const needle = fold(text.trim())
  const skip = new Set(without.map((one) => one.toLowerCase()))
  const scored: { person: Known; rank: number }[] = []
  for (const [key, person] of people) {
    if (skip.has(key)) continue
    const name = fold(person.name)
    const rank = name.startsWith(needle) ? 3 : name.split(/[\s,.-]+/).some((word) => word.startsWith(needle)) || key.startsWith(needle) ? 2 : name.includes(needle) || key.includes(needle) ? 1 : 0
    if (rank) scored.push({ person, rank })
  }
  return scored.sort((a, b) => b.rank - a.rank || b.person.count - a.person.count || a.person.email.localeCompare(b.person.email)).slice(0, limit).map(({ person }) => person)
}
