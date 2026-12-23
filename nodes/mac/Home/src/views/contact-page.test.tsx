// @vitest-environment happy-dom
import { act, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { MailDesk } from "@/bridge/mail"
import type { Inbound, MacContact, Outbound } from "@/bridge/types"
import type { Contact } from "@/lib/contacts"
import { openDetail, useDetail } from "@/lib/detail"
import { MAIL_CAPABILITY, MAIL_EVENT, type MailRow } from "@/lib/mail"
import { RemyProvider } from "@/state"
import { ContactsView } from "./contacts"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const NOW = new Date(2026, 5, 10, 9).getTime()
const book: MacContact[] = [
  { id: "a", name: "Ana Ruiz", organization: "Birch Studio", title: "Designer", emails: ["ana@example.com"], phones: ["+1 (415) 555-0106"] },
  { id: "b", name: "Ben Ito", organization: "Birch Studio", emails: ["ben@example.com"], phones: [] },
  { id: "c", name: "Cy Adeyemi", organization: "", emails: [], phones: ["+1 (604) 555-0112"] },
]
const row = (id: string, email: string, subject: string): MailRow => ({ id, account: "k", subject, people: [{ name: "", email }], snippet: "", at: NOW - 1000, unread: false, starred: false, labels: [], messages: [id] })

const cleanup: (() => void)[] = []
beforeEach(() => { vi.useFakeTimers({ now: NOW }) })
afterEach(() => { cleanup.splice(0).forEach(fn => fn()); vi.useRealTimers() })

function open({ features = [] as string[], more = undefined as ((person: Contact) => ReactNode) | undefined } = {}) {
  let emit = (_: Inbound) => {}
  const sent: Outbound[] = []
  const client = new RemyClient({ send: message => sent.push(message), subscribe: fn => { emit = fn; return () => {} } })
  const push = (message: unknown) => act(() => emit(message as Inbound))
  const container = document.body.appendChild(document.createElement("div"))
  let root = createRoot(container)
  const show = () => act(() => root.render(<RemyProvider client={client}><ContactsView more={more} /></RemyProvider>))
  const leave = () => { act(() => root.unmount()); root = createRoot(container) }
  client.mail.start(MailDesk)
  client.start()
  push({ type: "connection", state: "online" })
  push({ type: "features", types: features })
  push({ type: "settings", settings: { hotkey: "", apps: [], contacts: true } })
  push({ type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected" }, { slug: "googlecalendar", name: "Calendar", status: "connected" }] })
  push({ type: "feed", id: sent.find(m => m.type === "feed.get")!.id, contacts: [], items: [] })
  show()
  const asked = (type: string) => sent.filter(m => m.type === type) as (Outbound & { id: string; [key: string]: unknown })[]
  push({ type: "contacts.mac", id: asked("contacts.mac")[0].id, status: "ready", entries: book })
  cleanup.push(() => { act(() => root.unmount()); container.remove(); client.dispose() })
  const pick = (name: string) => act(() => { [...container.querySelectorAll<HTMLElement>("[role=option]")].find(el => el.getAttribute("aria-label")!.startsWith(name))!.click() })
  const key = (key: string, target: Element = container.querySelector("[data-contact-list]")!) => act(() => { target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })) })
  const settle = (ms = 200) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  const page = () => container.querySelector("[aria-label='Contact details']")!
  const type = (value: string) => act(() => {
    const input = container.querySelector("input")!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  return { client, container, push, sent, asked, pick, key, settle, page, show, leave, type }
}

it("reads Mac Contacts by itself, without a prompt, once macOS allows it", () => {
  const { asked, page } = open()
  expect(asked("contacts.mac")).toMatchObject([{ requestAccess: false }])
  expect(page().querySelector("h2")!.textContent).toBe("Ana Ruiz")
  expect(page().textContent).toContain("Designer, Birch Studio")
})

it("never shows an answer on someone it wasn't asked for", async () => {
  const { asked, page, pick, push, settle } = open()
  await settle()
  pick("Cy")
  await settle()
  const [ana, cy] = asked("contacts.messages")
  expect([ana.contact, cy.contact]).toEqual(["a", "c"])
  push({ type: "contacts.messages", id: ana.id, messages: [{ id: "1", at: NOW, text: "For Ana only", handle: "+14155550106" }] })
  expect(page().textContent).not.toContain("For Ana only")
  expect(page().querySelector("[aria-label=Messages]")).toBeNull()
  pick("Ana")
  expect(page().textContent).toContain("For Ana only")
})

it("asks nothing about the people he only arrows past", async () => {
  const { asked, key, page, settle } = open()
  key("ArrowDown")
  key("ArrowDown")
  expect(page().querySelector("h2")!.textContent).toBe("Cy Adeyemi")
  await settle()
  expect(asked("contacts.photo").map(m => m.contact)).toEqual(["c"])
})

it("shows his Gmail with them, and a failed part says so while the rest stays", async () => {
  const { asked, page, push, settle } = open({ features: [MAIL_CAPABILITY] })
  await settle()
  const search = asked("mail.list").find(m => JSON.stringify(m.view).includes("ana@example.com"))!
  push({ type: "mail.page", id: search.id, page: { account: "k", rows: [row("t", "ana@example.com", "Glaze samples"), row("u", "other@example.com", "Someone else's")] }, left: 0 })
  await settle(0)
  expect(page().querySelector("[aria-label=Mail]")!.textContent).toContain("Glaze samples")
  expect(page().textContent).not.toContain("Someone else's")
  await settle(30_000)
  expect(page().textContent).toContain("Couldn’t load")
  expect(page().textContent).toContain("Glaze samples")
  expect(page().querySelector("h2")!.textContent).toBe("Ana Ruiz")
})

it("opens an email Remy had seen in Mail once Gmail says which conversation it's in, and its card when Gmail can't", async () => {
  const opened: unknown[] = []
  const hear = (event: Event) => opened.push((event as CustomEvent).detail)
  window.addEventListener(MAIL_EVENT, hear)
  cleanup.push(() => window.removeEventListener(MAIL_EVENT, hear))
  let card: unknown
  const Card = () => { card = useDetail(); return null }
  const root = createRoot(document.createElement("div"))
  act(() => root.render(<Card />))
  cleanup.push(() => { act(() => { openDetail(null); root.unmount() }) })
  const { asked, page, pick, push, settle } = open({ features: [MAIL_CAPABILITY] })
  const seen = (id: string, name: string, email: string) => ({ id: "gmail:k:" + id, app: "gmail", kind: "reply", from: { name, email }, title: "Kiln times", at: NOW - 1000 })
  push({ type: "feed", contacts: [], items: [seen("m2", "Ana Ruiz", "ana@example.com"), seen("m9", "Ben Ito", "ben@example.com")] })
  const press = () => act(() => { [...page().querySelectorAll<HTMLElement>("[aria-label=Mail] button")].find(button => button.textContent!.includes("Kiln times"))!.click() })
  const search = (email: string) => asked("mail.list").find(m => JSON.stringify(m.view).includes(email))!
  press()
  await settle()
  expect(opened).toEqual([])
  expect(card).toBeNull()
  push({ type: "mail.page", id: search("ana@example.com").id, page: { account: "k", rows: [{ ...row("t", "ana@example.com", "Kiln times"), messages: ["m1", "m2"] }] }, left: 0 })
  await settle(0)
  expect(opened).toEqual([{ kind: "open", account: "k", thread: "t" }])
  expect(card).toBeNull()
  pick("Ben")
  press()
  await settle()
  push({ type: "error", id: search("ben@example.com").id, error: "Gmail didn't answer" })
  await settle(0)
  expect(opened).toHaveLength(1)
  expect(card).toMatchObject({ kind: "feed", id: "gmail:k:m9" })
})

it("works without the Mail view: no Gmail search, no empty headings, and Email opens the Mac's mail app", async () => {
  const { asked, page, sent, settle } = open()
  await settle()
  expect(asked("mail.list")).toEqual([])
  expect([...page().querySelectorAll("section")]).toEqual([])
  act(() => { [...page().querySelectorAll("button")].find(button => button.textContent === "Email")!.click() })
  expect(sent.at(-1)).toMatchObject({ type: "open", target: "mailto:ana%40example.com" })
})

it("finds anyone from search, opens them with Enter and goes back to the list with Escape", () => {
  const { container, key, page, type } = open()
  const input = container.querySelector("input")!
  key("/", document.body)
  expect(document.activeElement).toBe(input)
  type("birch")
  expect(container.querySelectorAll("[role=option]")).toHaveLength(2)
  key("ArrowDown", input)
  expect(page().querySelector("h2")!.textContent).toBe("Ben Ito")
  key("Enter", input)
  expect(document.activeElement).toBe(page())
  key("Escape", input)
  expect(input.value).toBe("")
  expect(container.querySelectorAll("[role=option]")).toHaveLength(3)
  expect(page().querySelector("h2")!.textContent).toBe("Ben Ito")
})

it("shows a recovered name without giving that address the name's to-dos or shared work", () => {
  const work = (id: string, name: string, handle: string, at: number) => ({ app: "gmail", id, title: "Re: Lunch", at, name, handle })
  const pages = (more?: (person: Contact) => ReactNode) => {
    const { container, page, push } = open({ more })
    push({ type: "feed", items: [], contacts: [work("s", "d.wu@other.test", "d.wu@other.test", NOW - 1000), work("m", "Dana Wu", "dana@example.org", NOW - 2000)], names: [{ app: "gmail", id: "p", handle: "d.wu@other.test", name: "Dana Wu" }] })
    push({ type: "tasks", lists: [], tasks: [{ id: "t", list: "l", title: "Call Dana Wu" }] })
    return [...container.querySelectorAll<HTMLElement>("[role=option]")].filter(el => el.getAttribute("aria-label")!.startsWith("Dana Wu")).map(el => {
      act(() => { el.click() })
      expect(page().querySelector("h2")!.textContent).toBe("Dana Wu")
      return page().textContent!
    }).sort((a, b) => Number(a.includes("d.wu@other.test")) - Number(b.includes("d.wu@other.test")))
  }
  const [known, bare] = pages()
  expect(known).toContain("Call Dana Wu")
  expect(bare).toContain("d.wu@other.test")
  expect(bare).not.toContain("Call Dana Wu")
  expect(pages(person => <p>Shared work for {person.name}</p>)[1]).toContain("Shared work for d.wu@other.test")
})

it("comes back to the same person, group and search", () => {
  const { container, leave, page, pick, show, type } = open()
  act(() => { container.querySelector<HTMLElement>("nav [title='Birch Studio']")!.click() })
  expect(container.querySelectorAll("[role=option]")).toHaveLength(2)
  pick("Ben")
  leave()
  show()
  expect(container.querySelectorAll("[role=option]")).toHaveLength(2)
  expect(page().querySelector("h2")!.textContent).toBe("Ben Ito")
  type("cy")
  leave()
  show()
  expect(container.querySelector("input")!.value).toBe("cy")
})
