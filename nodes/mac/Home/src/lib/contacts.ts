import type { ConnectedApp, ContactWork, MacContact } from "@/bridge/types"

export interface Contact {
  id: string
  name: string
  organization: string
  mac: boolean
  emails: string[]
  phones: string[]
  work: ContactWork[]
  subtitle: string
  search: string
}

const email = (value: string) => value.trim().toLowerCase()
const fold = (value: string) => value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()
const values = (items: string[]) => [...new Set(items.map(item => item.trim()).filter(Boolean))]

export function directory(mac: MacContact[], work: ContactWork[], apps: ConnectedApp[]) {
  const active = new Map(apps.filter(app => app.status === "connected").map(app => [app.slug, app.name]))
  const people = new Map<string, Contact>()
  const byEmail = new Map<string, Contact | null>()
  for (const entry of mac) {
    const id = "mac:" + entry.id
    const emails = values(entry.emails)
    const phones = values(entry.phones)
    const organization = entry.organization.trim()
    const name = entry.name.trim() || organization || emails[0] || phones[0]
    if (!name || !entry.id || people.has(id)) continue
    const person: Contact = { id, name, organization, mac: true, phones, emails, work: [], subtitle: "", search: "" }
    people.set(id, person)
    for (const key of new Set(emails.map(email))) byEmail.set(key, byEmail.has(key) ? null : person)
  }
  for (const row of work) {
    if (!active.has(row.app)) continue
    const mailbox = ["gmail", "outlook", "googlecalendar"].includes(row.app)
    const key = mailbox ? email(row.handle) : row.handle
    const id = mailbox ? "email:" + key : `${row.app}:${key}`
    let person = (mailbox ? byEmail.get(key) : null) ?? people.get(id)
    if (!person) {
      person = { id, name: row.name || row.handle, organization: "", mac: false, emails: mailbox ? [row.handle] : [], phones: [], work: [], subtitle: "", search: "" }
      people.set(id, person)
    }
    if (!person.work.length) person.id = id
    person.work.push(row)
  }
  for (const person of people.values()) {
    person.work.sort((a, b) => b.at - a.at)
    const first = person.work[0]
    person.subtitle = [person.organization, person.emails[0], person.phones[0], first && active.get(first.app), "Mac Contacts"]
      .find(value => value && value !== person.name) ?? ""
    person.search = fold([person.name, person.organization, ...person.emails, ...person.phones,
      ...person.phones.map(phone => phone.replace(/\D/g, "")), ...person.work.flatMap(row => [row.name, row.handle])].join("\n"))
  }
  return [...people.values()].sort((a, b) => (b.work[0]?.at ?? 0) - (a.work[0]?.at ?? 0) || a.name.localeCompare(b.name))
}

export function findContacts(people: Contact[], query: string) {
  const text = fold(query.trim())
  if (!text) return people
  const terms = /^[\d\s()+.-]+$/.test(text) && /\d/.test(text) ? [text.replace(/\D/g, "")] : text.split(/\s+/)
  return people.filter(person => terms.every(term => person.search.includes(term)))
}
