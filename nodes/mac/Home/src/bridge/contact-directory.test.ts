import { afterEach, expect, it, vi } from "vitest"
import type { MailRow } from "@/lib/mail"
import homeLink from "../../../Sources/Remy/HomeLink.swift?raw"
import { sourcesOf } from "./contact-sources"
import { ContactDirectory, mark } from "./contacts"
import type { ConnectedApp } from "./types"

type Sent = { type: string; id: string; [key: string]: unknown }
function open() {
  const sent: Sent[] = []
  const contacts = new ContactDirectory(message => sent.push(message as Sent))
  const sources = sourcesOf(contacts)
  const last = (type: string) => sent.filter(message => message.type === type).at(-1)!
  const read = () => {
    contacts.readMac()
    contacts.receive({ type: "contacts.mac", id: last("contacts.mac").id, status: "ready", entries: [{ id: "a", name: "Ana Ruiz", organization: "", emails: ["ana@example.com"], phones: [] }] })
  }
  return { contacts, sources, sent, last, read }
}
const apps: ConnectedApp[] = [{ slug: "gmail", name: "Gmail", status: "connected" }, { slug: "googlecalendar", name: "Calendar", status: "connected" }]
const row = (id: string) => ({ id, account: "k", subject: id, people: [], at: 1, messages: [], labels: [] }) as unknown as MailRow
afterEach(() => { vi.useRealTimers() })

it("files a late answer under the person it was asked for", () => {
  const { contacts, sources, sent } = open()
  sources.loadPhoto("a")
  sources.loadChat({ contact: "a" })
  sources.loadPhoto("b")
  const [photo, chat] = sent
  contacts.answer({ type: "contacts.photo", id: photo.id, photo: "data:a" })
  contacts.answer({ type: "contacts.messages", id: chat.id, messages: [{ id: "1", at: 1, text: "Hi", handle: "+14155550106" }] })
  contacts.answer({ type: "contacts.photo", id: "contacts-photo-99", photo: "data:x" })
  expect(contacts.snapshot().photos).toEqual({ a: "data:a" })
  expect(Object.keys(contacts.snapshot().chats)).toEqual(["a"])
  sources.loadPhoto("a")
  expect(sent.filter(message => message.contact === "a" && message.type === "contacts.photo")).toHaveLength(1)
})

it("forgets the cards, photos and texts when access is turned off, and takes no answer still on its way", () => {
  const { contacts, sources, last, read } = open()
  read()
  sources.loadPhoto("a")
  contacts.answer({ type: "contacts.photo", id: last("contacts.photo").id, photo: "data:a" })
  sources.loadChat({ contact: "a" })
  contacts.receive({ type: "contacts.revoked" })
  contacts.answer({ type: "contacts.messages", id: last("contacts.messages").id, messages: [{ id: "1", at: 1, text: "Hi", handle: "x" }] })
  expect(contacts.snapshot()).toMatchObject({ status: "denied", mac: [], photos: {}, chats: {} })
})

it("reads Mac Contacts by itself only once macOS allows it, and never asks for that", () => {
  const { contacts, sent } = open()
  contacts.openMac(undefined)
  contacts.openMac(false)
  expect(sent).toEqual([])
  contacts.openMac(true)
  expect(sent).toMatchObject([{ type: "contacts.mac", requestAccess: false }])
})

it("drops mail that lands after he signs out, and keeps what it had when a search fails", async () => {
  const { contacts, sources } = open()
  let answer = (_: { rows: MailRow[]; errors: string[] }) => {}
  sources.loadMail("q", () => new Promise(done => { answer = done }))
  await Promise.resolve()
  contacts.clear(true)
  answer({ rows: [row("late")], errors: [] })
  await vi.waitFor(() => expect(contacts.snapshot().mail).toEqual({}))
  sources.loadMail("q", async () => ({ rows: [row("one")], errors: [] }))
  await vi.waitFor(() => expect(contacts.snapshot().mail.q).toMatchObject({ state: "ready", rows: [{ id: "one" }] }))
  sources.loadMail("q", async () => { throw new Error("no") }, true)
  await vi.waitFor(() => expect(contacts.snapshot().mail.q).toMatchObject({ state: "failed", rows: [{ id: "one" }] }))
})

it("reads meetings either side of today, says when they didn't come, and shows none from an app he removed", () => {
  vi.useFakeTimers()
  const { contacts, sources, sent } = open()
  sources.loadMeetings()
  const [before, after] = sent
  expect(before.to).toBe(after.from)
  const event = (id: string, start: number) => ({ id, calendar: "c", title: id, start, end: start + 1, attendees: [{ name: "Ana", email: "ana@example.com" }] })
  const calendars = [{ id: "c", name: "c", source: "googlecalendar", account: "", color: "", writable: true, shown: true }]
  contacts.answer({ type: "calendar", id: before.id, from: 0, to: 0, calendars, events: [event("past", (before.from as number) + 1)] })
  expect(contacts.snapshot().meetings).toMatchObject({ state: "loading", rows: [{ id: "past" }] })
  vi.advanceTimersByTime(30_000)
  expect(contacts.snapshot().meetings).toMatchObject({ state: "failed", rows: [{ id: "past" }] })
  expect(contacts.people(apps).all.map(person => person.name)).toEqual(["Ana"])
  expect(contacts.people(apps.slice(0, 1)).all).toEqual([])
})

it("works everyone out once while nothing has changed", () => {
  const { contacts, read } = open()
  read()
  const people = contacts.people(apps)
  expect(contacts.people([...apps])).toBe(people)
  contacts.pin(people.all[0])
  expect(contacts.people(apps)).toBe(people)
  expect(contacts.snapshot().pinned).toContain(mark("email:ana@example.com"))
  expect(JSON.stringify(contacts.snapshot().pinned)).not.toContain("ana")
  contacts.pin(people.all[0])
  expect(contacts.snapshot().pinned).toEqual([])
})

it("keeps every request about a contact on this Mac", () => {
  const brain = homeLink.split("private static let loads")[0]
  for (const type of ["contacts.photo", "contacts.messages", "contacts.open"]) {
    expect(brain).not.toContain(`"${type}"`)
    expect(homeLink).toContain(`"${type}"`)
  }
})

it("keeps the names that came beside the feed out of who he can write to", () => {
  const { contacts } = open()
  const sent = (handle: string) => ({ app: "gmail", id: handle, handle, name: handle, title: "Re", at: 1 })
  const called = (id: string, handle: string, name: string) => ({ app: "gmail", id, handle, name })
  contacts.update([sent("priya@example.com"), sent("shared@example.org")], [called("p", "priya@example.com", "Priya Shah"), called("s1", "shared@example.org", "Dana Wu"), called("s2", "shared@example.org", "Jordan Lee"), called("l", "later@example.com", "Sam Ortiz")])
  const { all, named } = contacts.people(apps)
  expect(all.map(person => person.name)).toEqual(["priya@example.com", "shared@example.org"])
  expect(named.map(person => person.name)).toEqual(["Priya Shah", "shared@example.org"])
})
