import { expect, it } from "vitest"
import type { CalendarSource, CalEvent, ConnectedApp, ContactWork, MacContact } from "@/bridge/types"
import type { MailRow } from "@/lib/mail"
import type { SavedContact } from "@/work/model"
import { addressNames, directory, findContacts, mailWork, meetingWork, namedPeople, nameGuests, phoneKey } from "./contacts"
import { byName, firstNames, isTheirs, letterOf, mailQuery, mentions } from "./person"

const card = (id: string, name: string, more: Partial<MacContact> = {}): MacContact => ({ id, name, organization: "", emails: [], phones: [], ...more })
const apps: ConnectedApp[] = ["gmail", "googlecalendar", "slack"].map(slug => ({ slug, name: slug, status: "connected", ...(slug === "gmail" && { account: "me@example.com" }) }))
const mail = (id: string, handle: string, name: string, at = 1): ContactWork => ({ app: "gmail", id, handle, name, title: id, at })

it("reads one number from the ways people write it, and never matches on the last digits alone", () => {
  for (const same of ["+1 (415) 555-0106", "415.555.0106", "1 415 555 0106", "+14155550106 ext. 12", "(415) 555-0106 x9"]) expect(phoneKey(same)).toBe("+14155550106")
  expect(phoneKey("+44 20 7946 0106")).toBe("+442079460106")
  expect(phoneKey("555-0106")).toBe("5550106")
  const people = directory([card("a", "Ana Ruiz", { phones: ["(415) 555-0106", "+1 415 555 0106"] }), card("b", "Ben Ito", { phones: ["555-0106"] })],
    [{ app: "messages", id: "m", handle: "+14155550106", name: "", title: "Hi", at: 1 }], apps)
  expect(people).toHaveLength(2)
  expect(people[0]).toMatchObject({ name: "Ana Ruiz", phones: ["(415) 555-0106"], work: [{ id: "m" }] })
})

it("makes one person of a card, mail and a meeting that share an address, and two of a shared name", () => {
  const calendars = [{ id: "c", source: "googlecalendar" }] as CalendarSource[]
  const events = [{ id: "e", calendar: "c", title: "Lunch", start: 5, end: 6, attendees: [{ name: "ana", email: "Ana@Example.com" }, { name: "Me", email: "me@example.com", you: true }] }] as CalEvent[]
  const people = directory([card("a", "Ana Ruiz", { emails: ["ana@example.com"] }), card("b", "Ana Ruiz", { emails: ["ruiz@example.org"] })],
    [mail("m", "ANA@example.com ", "Ana"), mail("own", "me@example.com", "Me"), ...meetingWork(events, calendars)], apps, 10)
  expect(people.map(person => [person.name, person.work.map(row => row.id)])).toEqual([["Ana Ruiz", ["e", "m"]], ["Ana Ruiz", []]])
  expect(people[0].apps).toEqual(["mac", "googlecalendar", "gmail"])
})

it("shows someone once when an app gives only their full name, and guesses at nobody", () => {
  const slack = (id: string, handle: string, name: string, at: number): ContactWork => ({ app: "slack", id, handle, name, title: id, at })
  const list = (mac: MacContact[], work: ContactWork[]) => directory(mac, work, apps, 10).map(person => [person.name, person.work.map(row => row.id)])
  const ana = card("a", "Ana Ruiz", { emails: ["ana@example.com"] }), other = card("b", "Ana Ruiz", { emails: ["ruiz@example.org"] })
  expect(list([ana], [mail("m", "ana@example.com", "Ana"), slack("s", "@ana", "ana  ruiz", 4)])).toEqual([["Ana Ruiz", ["s", "m"]]])
  expect(list([ana, other], [mail("m", "ana@example.com", "Ana"), slack("s", "@ana", "Ana Ruiz", 4)])).toEqual([["Ana Ruiz", ["s", "m"]], ["Ana Ruiz", []]])
  expect(list([ana, other], [slack("s", "@ana", "Ana Ruiz", 4)])).toHaveLength(3)
  expect(list([ana], [slack("s", "@ana", "Ana Ruiz", 4), slack("t", "@ana2", "Ana Ruiz", 3)])).toEqual([["Ana Ruiz", ["s"]], ["Ana Ruiz", ["t"]], ["Ana Ruiz", []]])
  expect(list([card("a", "Ana")], [slack("s", "@ana", "Ana", 4)])).toHaveLength(2)
  const [person] = directory([ana], [slack("s", "@ana", "Ana Ruiz", 4)], apps, 10)
  expect([person.ids, person.apps]).toEqual([["mac:a", "email:ana@example.com", "slack:@ana"], ["mac", "slack"]])
})

it("joins someone's second address by their full name, never two cards and never a name many senders share", () => {
  const list = (mac: MacContact[], work: ContactWork[]) => directory(mac, work, apps, 10).map(person => [person.name, person.emails, person.work.map(row => row.id)])
  const ana = card("a", "Ana Ruiz", { emails: ["ana@example.com"], labels: { "ana@example.com": "work" } }), other = card("b", "Ana Ruiz", { emails: ["ruiz@example.org"] })
  const home = mail("h", "ana@home.example", "Ana  Ruiz", 5), work = mail("w", "ana@example.com", "Ana Ruiz", 3)
  expect(list([ana], [home, work])).toEqual([["Ana Ruiz", ["ana@example.com", "ana@home.example"], ["h", "w"]]])
  expect(list([], [home, work])).toEqual([["Ana Ruiz", ["ana@example.com", "ana@home.example"], ["h", "w"]]])
  expect(list([ana, other], [home, work])).toHaveLength(3)
  expect(list([], [mail("s", "help@one.example", "Customer Support"), mail("t", "help@two.example", "Customer Support")])).toHaveLength(2)
  expect(list([], [mail("s", "ana@one.example", "Ana"), mail("t", "ana@two.example", "Ana")])).toHaveLength(2)
  const [person] = directory([ana], [home], apps, 10)
  expect(person.ids).toEqual(["mac:a", "email:ana@example.com", "email:ana@home.example"])
  expect(isTheirs(person, "ANA@home.example", "Ana")).toBe(true)
})

it("gives an address on two cards to neither, and goes by the name it was used with", () => {
  const people = directory([card("l", "Lena Park", { emails: ["parks@example.com"] }), card("t", "Theo Park", { emails: ["parks@example.com"] })], [mail("m", "parks@example.com", "Theo Park")], apps)
  expect(people).toHaveLength(3)
  const [shared, lena, theo] = people
  expect(shared.cards?.map(holder => holder.name)).toEqual(["Lena Park", "Theo Park"])
  expect(isTheirs(lena, "parks@example.com", "Theo Park")).toBe(false)
  expect(isTheirs(theo, "Parks@example.com", "theo  park")).toBe(true)
  expect([lena, theo].every(person => isTheirs(person, "parks@example.com", "The Parks"))).toBe(true)
  expect(isTheirs(lena, undefined, "Lena Park")).toBe(false)
})

it("doesn't take everyone on a long recipient list for someone he knows", () => {
  const row = { account: "k", id: "t", subject: "All hands", at: 1, people: Array.from({ length: 12 }, (_, i) => ({ name: `P${i}`, email: `p${i}@example.com` })) } as MailRow
  const people = directory([card("a", "P Three", { emails: ["p3@example.com"] })], mailWork([row]), apps)
  expect(people.map(person => [person.name, person.work.length])).toEqual([["P Three", 1]])
})

it("puts a name that starts with the search first and finds numbers however they are typed", () => {
  const people = directory([card("1", "Diana Alder", { organization: "Ana Works" }), card("2", "José Ana"), card("3", "Ana Ruiz", { phones: ["+1 (415) 555-0106"] }), card("4", "李")], [], apps)
  expect(findContacts(people, "ana").map(person => person.id)).toEqual(["mac:3", "mac:2", "mac:1"])
  expect(findContacts(people, "jose")).toHaveLength(1)
  expect(findContacts(people, "(415) 555").map(person => person.id)).toEqual(["mac:3"])
  expect(findContacts(people, "nobody")).toEqual([])
  expect(byName(people).map(letterOf)).toEqual(["A", "D", "J", "李"])
})

it("takes a first name for someone only when nobody else has it and it isn't an everyday word", () => {
  const people = directory([card("1", "Ana Ruiz", { emails: ["ana@example.com"] }), card("2", "Ben Ito"), card("3", "Ben Osei"), card("4", "Will Marsh")], [], apps)
  const about = (id: string) => mentions(people.find(person => person.id === id)!, firstNames(people))
  expect(about("mac:1")("Ask Ana about it")).toBe(true)
  expect(about("mac:1")("Banana bread, then Anatomy")).toBe(false)
  expect(about("mac:1")("cc ANA@example.com")).toBe(true)
  expect(about("mac:2")("Ben is out")).toBe(false)
  expect(about("mac:2")("ben ito is out")).toBe(true)
  expect(about("mac:4")("Will this work?")).toBe(false)
})

it("names a guest a calendar gives only by address, and keeps the address when it could be two people", () => {
  const guest = (email: string, name = email) => ({ name, email })
  const names = addressNames([card("a", "Ana Ruiz", { emails: ["ana@example.com", "desk@example.com"] }), card("b", "Ben Ito", { emails: ["desk@example.com"] })],
    [mail("p", "Priya@Example.com", "Priya Shah"), mail("s1", "shared@example.com", "Dana Wu"), mail("s2", "shared@example.com", "Jordan Lee"), mail("u", "unknown@example.com", "unknown@example.com")])
  const guests = [guest("ana@example.com"), guest("priya@example.com"), guest("priya@example.com", "P. from Acme"), guest("desk@example.com"), guest("shared@example.com"), guest("unknown@example.com"), guest("new@example.com")]
  expect(nameGuests(guests, names)).toEqual([guest("ana@example.com", "Ana Ruiz"), guest("priya@example.com", "Priya Shah"), ...guests.slice(2)])
})

it("trusts a card only for the addresses on it", () => {
  const names = addressNames([card("a", "Dana Wu", { emails: ["dana@example.org"] }), card("b", "Ana Ruiz", { emails: ["ana@example.org"] }), card("c", "Ana  Ruiz", { emails: ["ana@example.org", "desk@example.org"] }), card("d", "Ben Ito", { emails: ["desk@example.org"] })],
    [mail("s1", "shared@example.org", "Dana Wu"), mail("s2", "shared@example.org", "Jordan Lee"), mail("d", "dana@example.org", "D. Wu"), mail("f", "desk@example.org", "Front Desk")])
  expect([...names]).toEqual([["dana@example.org", "Dana Wu"], ["ana@example.org", "Ana  Ruiz"]])
  expect([...addressNames([card("e", "old@example.org", { emails: ["old@example.org", "new@example.org"] })], [])]).toEqual([])
})

it("shows someone known only by an address by name, without changing who he can write to", () => {
  const all = directory([], [mail("sent", "priya@example.com", "priya@example.com", 2), mail("m", "dana@example.org", "Dana Wu", 1)], apps, 10)
  const shown = namedPeople(all, addressNames([], [mail("p", "priya@example.com", "Priya Shah"), mail("x", "later@example.com", "Jordan Lee")]))
  expect(shown.map(person => [person.name, person.subtitle])).toEqual([["Priya Shah", "priya@example.com"], ["Dana Wu", "dana@example.org"]])
  expect(findContacts(shown, "priya sh").map(person => person.ids)).toEqual([all[0].ids])
  expect(all.map(person => person.name)).toEqual(["priya@example.com", "Dana Wu"])
})

it("asks Gmail for plain addresses only", () => {
  expect(mailQuery(["ana@example.com"])).toBe("{from:ana@example.com to:ana@example.com cc:ana@example.com}")
  expect(mailQuery(["ana@example.com} in:trash", "a b@example.com", "", "nobody"])).toBe("")
})

it("knows someone he saved by their addresses and accounts, and never by their name alone", () => {
  const dana: SavedContact = { id: "con_dana", name: "Dana Fox", emails: [{ value: "dana@example.com" }], phones: [], accounts: ["slack:@dana"] }
  const work = [mail("m", "dana@example.com", "Someone"), mail("n", "other@example.org", "Dana Fox"), { app: "slack", id: "s", handle: "@dana", name: "D", title: "s", at: 1 }]
  const people = directory([], work, apps, 10, [dana])
  expect(people.find((p) => p.saved)).toMatchObject({ name: "Dana Fox", emails: ["dana@example.com"] })
  expect(people.find((p) => p.saved)!.work.map((row) => row.id).sort()).toEqual(["m", "s"])
  expect(people.filter((p) => p.emails.includes("other@example.org")).map((p) => Boolean(p.saved))).toEqual([false])
})
