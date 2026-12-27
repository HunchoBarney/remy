// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { SavedContact } from "@/work/model"
import { MAIL_CAPABILITY } from "@/lib/mail"
import { sourcesOf } from "./contact-sources"
import { RemyClient } from "./client"
import { expirePeople, savedPeople } from "./saved-people"
import { clearing, PEOPLE_KEY, SNAPSHOT_KEY } from "./snapshot"
import type { ConnectedApp, ContactWork, Inbound, MacContact, Outbound } from "./types"

const DAY = 86_400_000
const START = Date.parse("2026-12-20T17:00:00Z")
const apps: ConnectedApp[] = [{ slug: "outlook", name: "Outlook", status: "connected" }]
const mac = (id: string, name: string, emails: string[] = []): MacContact => ({ id, name, organization: "Film Club", emails, phones: ["+1 (415) 555-0103"] })
const mail = (name: string, handle: string, title = "Friday plans"): ContactWork => ({ app: "outlook", id: `outlook:k:${handle}`, name, handle, title, at: Date.now() - 1000 })
const saved = (id: string, name: string, email: string) => ({ id, name, emails: [{ value: email }], phones: [] }) as SavedContact
const cards = [mac("a", "Ana Ruiz", ["ana@example.com"]), mac("b", "Ben Cole", ["ben@example.com"])]

function open() {
  let emit = (_: Inbound) => {}
  const sent: Outbound[] = []
  const client = new RemyClient({ send: message => sent.push(message), subscribe: fn => { emit = fn; return () => {} } })
  client.start()
  const people = savedPeople(client)
  const push = (message: Inbound) => emit(message)
  const online = (has = apps) => { push({ type: "connection", state: "online" }); push({ type: "apps", id: sent.filter(m => m.type === "apps.list").at(-1)!.id, apps: has } as Inbound) }
  const readMac = (entries: MacContact[]) => {
    client.contacts.readMac(false)
    push({ type: "contacts.mac", id: sent.filter(m => m.type === "contacts.mac").at(-1)!.id, status: "ready", entries })
  }
  const readMail = (contacts: ContactWork[], unread: { reading?: string[]; partial?: string[] } = {}) => {
    client.contacts.set({ meetings: { rows: [], state: "ready", at: Date.now() } })
    push({ type: "feed", id: sent.filter(m => m.type === "feed.get").at(-1)!.id!, contacts, items: [], ...unread })
  }
  const names = () => people.snapshot().people.map(person => person.name)
  const pending = () => [...people.snapshot().pending].map(person => person.name)
  return { client, push, sent, online, readMac, readMail, names, pending, people }
}
/** The page goes away as it is, once it has had a second to save. */
const close = () => { vi.advanceTimersByTime(1000); vi.clearAllTimers(); clearing.clear() }
const disk = () => localStorage.getItem(PEOPLE_KEY)

function firstDay() {
  const home = open()
  home.online()
  home.readMac(cards)
  home.readMail([mail("Cleo Park", "cleo@example.com")])
  close()
}

beforeEach(() => {
  vi.useFakeTimers({ now: START })
  localStorage.clear()
  window.webkit = { messageHandlers: { remy: { postMessage: () => {} } } }
  window.remyHomeKey = "home-a"
})
afterEach(() => {
  close()
  vi.useRealTimers()
  delete window.webkit
  delete window.remyHomeKey
})

it("opens with the names and addresses it had, in the same order, and keeps nothing else about them", () => {
  firstDay()
  expect(Object.keys(JSON.parse(disk()!)).sort()).toEqual(["key", "people", "v"])
  for (const person of JSON.parse(disk()!).people) expect(["at", "emails", "id", "name", "recent"]).toEqual(expect.arrayContaining(Object.keys(person)))
  for (const kept of ["Film Club", "555", "Friday"]) expect(disk()).not.toContain(kept)
  const { names, pending, people, client } = open()
  expect(names().sort()).toEqual(["Ana Ruiz", "Ben Cole", "Cleo Park"])
  expect(pending()).toHaveLength(3)
  expect(people.snapshot().recent.map(person => person.name)).toEqual(["Cleo Park"])
  expect(client.contacts.people(client.state.apps).all).toEqual([])
})

it("never keeps a number, or someone who has no name or address", () => {
  const home = open()
  home.online()
  home.readMac([mac("a", "")])
  home.readMail([{ app: "messages", id: "messages:k:1", name: "", handle: "+14155550199", title: "Hi", at: START }])
  close()
  expect(disk() ?? "").not.toContain("555")
})

it("shows nobody after three days and deletes them, however often Remy was opened in between", () => {
  firstDay()
  for (const day of [1, 2]) {
    vi.setSystemTime(START + day * DAY)
    expect(open().names()).toHaveLength(3)
    close()
  }
  vi.setSystemTime(START + 3 * DAY + 5000)
  expect(open().names()).toEqual([])
  expect(disk()).toBeNull()
})

it("does not renew a card name or second address from mail to the first address", () => {
  const home = open()
  home.online()
  home.readMac([mac("a", "Old name", ["a@example.com", "b@example.com"])])
  vi.setSystemTime(START + 2 * DAY)
  home.readMail([mail("", "a@example.com"), mail("Fresh", "fresh@example.com")])
  close()
  expect(disk()).toContain("b@example.com")
  vi.setSystemTime(START + 3 * DAY + 3_600_000)
  expect(open().names()).toEqual(["Fresh"])
  expect(disk()).not.toContain("b@example.com")
  expect(disk()).not.toContain("Old name")
})

it("does not save a display-only name under the address's read time", () => {
  const home = open()
  home.online()
  home.client.contacts.update([mail("", "a@example.com")], [mail("Display only", "a@example.com")])
  expect(home.names()).toEqual(["Display only"])
  close()
  expect(open().names()).toEqual(["a@example.com"])
})

it("does not trust a v1 joined card's latest timestamp or clear the rest of Home", () => {
  vi.setSystemTime(START + 2 * DAY)
  firstDay()
  localStorage.setItem(PEOPLE_KEY, JSON.stringify({ v: 1, key: "home-a", people: [
    { id: "mac:a", name: "Old name", emails: ["a@example.com", "b@example.com"], at: START + 2 * DAY },
  ] }))
  vi.setSystemTime(START + 3 * DAY + 3_600_000)
  const home = open()
  expect(home.names()).toEqual([])
  expect(disk()).toBeNull()
  expect(home.client.state.apps).toHaveLength(1)
})

it("counts three days for each person, from when a source last had them", () => {
  firstDay()
  vi.setSystemTime(START + 2 * DAY)
  const home = open()
  home.online()
  home.readMac(cards)
  close()
  vi.setSystemTime(START + 3 * DAY + 5000)
  expect(open().names().sort()).toEqual(["Ana Ruiz", "Ben Cole"])
  expect(disk()).not.toContain("cleo")
})

it("lets someone's three days run out in an open window too", () => {
  firstDay()
  const home = open()
  expect(home.names()).toHaveLength(3)
  vi.advanceTimersByTime(3 * DAY + 5000)
  expect(home.names()).toEqual([])
  expect(disk()).toBeNull()
})

it("expires saved names and addresses at the three-day boundary, even with a save pending", () => {
  firstDay()
  vi.setSystemTime(START + 3 * DAY - 1)
  const home = open()
  expect(home.pending()).toHaveLength(3)
  vi.advanceTimersByTime(1)
  expect(home.names()).toEqual([])
  expect(disk()).toBeNull()
  close()
  expect(open().names()).toEqual([])
})

it("forgets the open offline Home if its key changes without a preceding clear", () => {
  firstDay()
  const home = open()
  home.push({ type: "connection", state: "offline" })
  expect(home.pending()).toHaveLength(3)
  home.push({ type: "home.key", key: "home-a" })
  expect(home.pending()).toHaveLength(3)
  home.push({ type: "home.key", key: "home-b" })
  expect(home.names()).toEqual([])
  expect(home.client.state.apps).toEqual([])
  close()
  expect(disk()).toBeNull()
  expect(localStorage.getItem(SNAPSHOT_KEY)).toBeNull()
  window.remyHomeKey = "home-a"
  expect(open().names()).toEqual([])
})

it("rejects expired names on the very first read at three days", () => {
  firstDay()
  vi.setSystemTime(START + 3 * DAY)
  expect(open().names()).toEqual([])
  expect(disk()).toBeNull()
})

it("deletes everyone at sign-out, on screen and on disk, and keeps nobody the last home still sends", () => {
  firstDay()
  const home = open()
  home.online()
  home.push({ type: "snapshot.clear" })
  expect(home.names()).toEqual([])
  expect(disk()).toBeNull()
  home.client.contacts.update([mail("Cleo Park", "cleo@example.com")])
  home.push({ type: "home.key", key: "home-b" })
  vi.advanceTimersByTime(5000)
  home.client.contacts.update([mail("Dev Shah", "dev@example.com")])
  vi.advanceTimersByTime(5000)
  expect(disk()).toBeNull()
})

it("shows nobody to another account, or to none, and deletes the copy", () => {
  for (const key of ["home-b", null]) {
    window.remyHomeKey = "home-a"
    firstDay()
    expect(disk()).not.toBeNull()
    window.remyHomeKey = key
    expect(open().names()).toEqual([])
    expect(disk()).toBeNull()
    close()
  }
})

it("drops someone he deleted as soon as the source answers, and they don't come back", () => {
  firstDay()
  const home = open()
  home.readMac([cards[1]])
  expect(home.names()).not.toContain("Ana Ruiz")
  expect(disk()).not.toContain("ana@")
  close()
  expect(open().names()).not.toContain("Ana Ruiz")
})

it("drops a contact deleted in Remy at once, without waiting to save", () => {
  const first = open()
  first.client.contacts.keep([saved("1", "Ana Ruiz", "ana@example.com"), saved("2", "Ben Cole", "ben@example.com")])
  close()
  const home = open()
  expect(home.names().sort()).toEqual(["Ana Ruiz", "Ben Cole"])
  home.client.contacts.keep([saved("2", "Ben Cole", "ben@example.com")])
  expect(home.names()).toEqual(["Ben Cole"])
  expect(disk()).not.toContain("ana@")
})

it("moves nobody while he looks, puts anyone new at the end, and takes today's order once he looks away", () => {
  firstDay()
  const home = open()
  const away = home.people.look()
  const before = home.names()
  home.readMac(cards)
  expect(home.names()).toEqual(before)
  expect(home.pending()).toEqual(["Cleo Park"])
  home.people.settle()
  expect(home.people.snapshot().held).toBe(true)
  home.online()
  home.push({ type: "settings", settings: { epoch: "e", account_key: "k", apps: [], hotkey: "", contacts: true } as never })
  home.readMail([{ ...mail("Dev Shah", "dev@example.com"), at: Date.now() - 500 }, mail("Cleo Park", "cleo@example.com")])
  expect(home.pending()).toEqual([])
  expect(home.names()).toEqual(["Cleo Park", "Ana Ruiz", "Ben Cole", "Dev Shah"])
  expect(home.people.snapshot().recent.map(person => person.name)).toEqual(["Cleo Park", "Dev Shah"])
  expect(home.people.snapshot().byName!.map(person => person.name)).toEqual(["Ana Ruiz", "Ben Cole", "Cleo Park", "Dev Shah"])
  vi.advanceTimersByTime(1000)
  expect(JSON.parse(disk()!).people.map((person: { name: string }) => person.name)).toEqual(["Dev Shah", "Cleo Park", "Ana Ruiz", "Ben Cole"])
  away()
  expect(home.people.snapshot().held).toBe(false)
  expect(home.names()).toEqual(["Dev Shah", "Cleo Park", "Ana Ruiz", "Ben Cole"])
})

it("takes today's order by itself while nobody looks, and when the window loses focus", () => {
  for (const looking of [false, true]) {
    firstDay()
    const home = open()
    if (looking) home.people.look()
    home.online()
    home.push({ type: "settings", settings: { epoch: "e", account_key: "k", apps: [], hotkey: "", contacts: false } as never })
    home.readMail([mail("Cleo Park", "cleo@example.com")])
    expect(home.people.snapshot().held).toBe(looking)
    window.dispatchEvent(new Event("blur"))
    expect(home.people.snapshot().held).toBe(false)
    close()
  }
})

const cleo = { name: "Cleo Park", email: "cleo@example.com" }
const dev = { name: "Dev Shah", email: "dev@example.com" }

function bothSources() {
  const home = open()
  home.online([{ slug: "gmail", name: "Gmail", status: "connected" }, { slug: "googlecalendar", name: "Google Calendar", status: "connected" }])
  home.push({ type: "features", types: [MAIL_CAPABILITY] })
  const sources = sourcesOf(home.client.contacts)
  const meetings = (past?: typeof cleo[], future?: typeof cleo[], age = 0, failed = false, checkedAt = Date.now()) => {
    sources.loadMeetings()
    const asks = home.sent.filter(m => m.type === "calendar.get").filter(m => m.id.startsWith("contacts-meetings-")).slice(-2)
    expect(asks).toHaveLength(2)
    asks.forEach(({ id, from, to }, i) => {
      const attendees = i ? future : past
      if (!attendees) return home.push({ type: "error", id, error: "Unavailable" })
      const calendars = [{ id: "c", name: "Work", source: "googlecalendar", color: "#888", shown: true, writable: true }]
      const start = from + DAY
      const events = attendees.length ? [{ id, calendar: "c", title: "Lunch", start, end: start + 1000, attendees }] : []
      const checks = [{ slug: "googlecalendar", status: failed ? "failed" as const : "ok" as const, checked_at: checkedAt }]
      home.push({ type: "calendar", id, from, to, calendars, events, age, checks })
    })
  }
  const sent = async (people: typeof cleo[], account = "a", errors: string[] = []) => {
    const rows = people.length ? [{ id: "t", account, subject: "Plans", at: START, people, snippet: "", unread: false, starred: false, labels: [], messages: [] }] : []
    sources.loadSent(async () => ({ rows, errors }))
    await vi.advanceTimersByTimeAsync(0)
    expect(home.client.contacts.snapshot().sent?.state).toBe(errors.length ? "failed" : "ready")
  }
  return { home, meetings, sent }
}

it("keeps the original meeting deadline after a split failure, a failed retry and an empty Sent refresh", async () => {
  const { home, meetings, sent } = bothSources()
  meetings([cleo])
  await sent([])
  expect(home.client.contacts.snapshot().meetings?.state).toBe("failed")
  vi.advanceTimersByTime(1000)
  expect(JSON.parse(disk()!).people).toMatchObject([{ name: cleo.name, at: START }])
  vi.setSystemTime(START + 2 * DAY)
  meetings()
  await sent([])
  expect(home.names()).toEqual([cleo.name])
  close()
  expect(JSON.parse(disk()!).people).toMatchObject([{ name: cleo.name, at: START }])
  vi.setSystemTime(START + 4 * DAY)
  expect(open().names()).toEqual([])
  expect(disk()).toBeNull()
})

it("dates only a shared person from the older Sent read, not another guest at the same meeting", async () => {
  const { meetings, sent } = bothSources()
  await sent([cleo])
  vi.setSystemTime(START + 2 * DAY)
  meetings([cleo, dev], [])
  close()
  expect(JSON.parse(disk()!).people).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: cleo.name, at: START }),
    expect.objectContaining({ name: dev.name, at: START + 2 * DAY }),
  ]))
  vi.setSystemTime(START + 4 * DAY)
  expect(open().names()).toEqual([dev.name])
  close()
  vi.setSystemTime(START + 5 * DAY)
  expect(open().names()).toEqual([])
})

it("distinguishes newly returned Sent rows from another mailbox kept through a partial read", async () => {
  const { sent } = bothSources()
  await sent([cleo])
  vi.setSystemTime(START + 2 * DAY)
  await sent([dev], "b", ["Unavailable"])
  close()
  vi.setSystemTime(START + 4 * DAY)
  expect(open().names()).toEqual([dev.name])
})

it("counts a cached page only once when its provider check is already 45 minutes old", () => {
  const checked = Date.parse("2026-12-20T10:00:00Z")
  const age = 45 * 60_000
  vi.setSystemTime(checked + age)
  const { meetings } = bothSources()
  meetings([cleo], [], age, false, checked)
  close()
  expect(JSON.parse(disk()!).people).toMatchObject([{ name: cleo.name, at: checked }])
  vi.setSystemTime(checked + 3 * DAY - 1)
  expect(open().names()).toEqual([cleo.name])
  vi.advanceTimersByTime(1)
  expect(disk()).toBeNull()
})

it("preserves the meeting check when an edit replaces the event and its guest becomes a saved contact", () => {
  const { home, meetings } = bothSources()
  meetings([cleo], [])
  const { contacts, edits } = home.client
  const original = contacts.snapshot().meetings!.rows[0]
  vi.setSystemTime(START + DAY)
  edits.saved(original, { title: "Brunch" })
  expect(contacts.meeting(original.id)).toMatchObject({ title: "Brunch" })
  expect(contacts.meeting(original.id)).not.toBe(original)
  contacts.keep([saved("1", cleo.name, cleo.email)])
  close()
  expect(JSON.parse(disk()!).people).toMatchObject([{ id: "saved:1", name: cleo.name, at: START }])
  expect(open().names()).toEqual([cleo.name])
  close()
  vi.setSystemTime(START + 3 * DAY)
  expect(open().names()).toEqual([])
})

it("counts the age of a cached meeting and clears its saved guest at sign-out", () => {
  const { home, meetings } = bothSources()
  meetings([cleo], [], DAY)
  vi.advanceTimersByTime(1000)
  expect(JSON.parse(disk()!).people).toMatchObject([{ name: cleo.name, at: START - DAY }])
  vi.setSystemTime(START + DAY)
  meetings([cleo, dev], [], 0, true)
  vi.advanceTimersByTime(1000)
  expect(JSON.parse(disk()!).people).toMatchObject([{ name: cleo.name, at: START - DAY }])
  home.push({ type: "snapshot.clear" })
  expect(disk()).toBeNull()
  vi.advanceTimersByTime(1000)
  expect(disk()).toBeNull()
})

it("keeps a saved name when a meeting gives only the address, until mail answers, and its three days don't start again", () => {
  firstDay()
  const home = open()
  home.online()
  const at = () => JSON.parse(disk()!).people.find((person: { name: string }) => person.name === "Cleo Park").at
  const before = at()
  vi.setSystemTime(START + DAY)
  const lunch = { id: "m", calendar: "c", title: "Lunch", start: START, end: START + 3_600_000, attendees: [{ name: "cleo@example.com", email: "cleo@example.com" }] }
  home.client.contacts.set({ calendars: [{ id: "c", name: "Work", source: "outlook", color: "#888", shown: true, writable: true }], meetings: { rows: [lunch], state: "ready", at: Date.now() } })
  expect(home.client.contacts.people(home.client.state.apps).named.map(person => person.name)).toEqual(["cleo@example.com"])
  expect(home.pending()).not.toContain("Cleo Park")
  expect(home.names()).toContain("Cleo Park")
  expect(home.names()).not.toContain("cleo@example.com")
  vi.advanceTimersByTime(1000)
  expect(at()).toBe(before)
})

it("lets nobody go because mail answered before his apps did", () => {
  firstDay()
  localStorage.setItem("remy.home.snapshot", "")
  const home = open()
  home.push({ type: "connection", state: "online" })
  home.readMail([mail("Cleo Park", "cleo@example.com")])
  expect(home.pending()).toContain("Cleo Park")
  expect(disk()).toContain("cleo@")
})

it("keeps who mail named while offline or while mail can't be read, and lets nobody go for it", () => {
  firstDay()
  const home = open()
  home.push({ type: "connection", state: "offline" })
  expect(home.names()).toHaveLength(3)
  home.online()
  home.readMail([], { reading: ["outlook"], partial: ["outlook"] })
  expect(home.names()).toContain("Cleo Park")
  expect(disk()).toContain("cleo@")
  home.client.refreshFeed()
  home.readMail([])
  expect(home.names()).not.toContain("Cleo Park")
  expect(disk()).not.toContain("cleo@")
})

it("lets nobody go because the connection went before his sent mail was read", () => {
  const gmail: ConnectedApp[] = [{ slug: "gmail", name: "Gmail", status: "connected" }]
  const first = open()
  first.online(gmail)
  first.readMail([{ ...mail("Cleo Park", "cleo@example.com"), app: "gmail", id: "gmail:k:cleo@example.com" }])
  close()
  const home = open()
  home.online(gmail)
  home.push({ type: "features", types: [MAIL_CAPABILITY] })
  home.readMail([])
  expect(home.names()).toEqual(["Cleo Park"])
  home.push({ type: "connection", state: "offline" })
  expect(home.names()).toEqual(["Cleo Park"])
  expect(disk()).toContain("cleo@")
})

it("doesn't start someone's three days again from an earlier read of his mail", () => {
  firstDay()
  const at = () => JSON.parse(disk()!).people.find((person: { name: string }) => person.name === "Cleo Park").at
  const before = at()
  vi.setSystemTime(START + DAY)
  const home = open()
  home.online()
  home.readMail([mail("Cleo Park", "cleo@example.com")], { partial: ["outlook"] })
  vi.advanceTimersByTime(1000)
  expect(at()).toBe(before)
  home.client.refreshFeed()
  home.readMail([mail("Cleo Park", "cleo@example.com")])
  vi.advanceTimersByTime(1000)
  expect(at()).toBeGreaterThan(before)
})

it("lets go of whoever only an app can name when he disconnects one, even while another can't be read", () => {
  firstDay()
  const both: ConnectedApp[] = [...apps, { slug: "googlecalendar", name: "Google Calendar", status: "connected" }]
  const home = open()
  home.online(both)
  home.readMail([], { partial: ["outlook"] })
  expect(home.names()).toContain("Cleo Park")
  home.client.loadApps()
  home.online()
  expect(home.names().sort()).toEqual(["Ana Ruiz", "Ben Cole"])
  expect(disk()).not.toContain("cleo@")
})

it("saves someone he adds at once, so closing Remy right after can't leave them out", () => {
  firstDay()
  const home = open()
  home.online()
  home.readMac(cards)
  vi.advanceTimersByTime(1000)
  home.readMac([...cards, mac("n", "Abe Moss", ["abe@example.com"])])
  expect(disk()).toContain("abe@example.com")
})

it("saves today's order for a card that also has mail", () => {
  firstDay()
  const home = open()
  home.people.look()
  home.readMac(cards)
  home.online()
  home.push({ type: "settings", settings: { epoch: "e", account_key: "k", apps: [], hotkey: "", contacts: true } as never })
  home.readMail([{ ...mail("Ana Ruiz", "ana@example.com"), at: Date.now() - 500 }, mail("Cleo Park", "cleo@example.com")])
  vi.advanceTimersByTime(1000)
  expect(home.people.snapshot().held).toBe(true)
  expect(JSON.parse(disk()!).people.map((person: { name: string }) => person.name)).toEqual(["Ana Ruiz", "Cleo Park", "Ben Cole"])
})

it("deletes old people even if he never opens People", () => {
  firstDay()
  vi.setSystemTime(START + DAY)
  expirePeople()
  expect(disk()).toContain("cleo@")
  vi.advanceTimersByTime(2 * DAY + 10_000)
  expect(disk()).toBeNull()
})

it("opens as if nothing was saved when the copy can't be read or there is no room to write it", () => {
  localStorage.setItem(PEOPLE_KEY, "{oops")
  expect(open().names()).toEqual([])
  expect(disk()).toBeNull()
  close()
  const full = vi.spyOn(localStorage, "setItem").mockImplementation(() => { throw new Error("full") })
  firstDay()
  full.mockRestore()
  expect(disk()).toBeNull()
})
