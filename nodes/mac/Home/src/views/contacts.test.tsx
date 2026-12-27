// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { ConnectedApp, ContactWork, Inbound, MacContact, Outbound } from "@/bridge/types"
import { Command, CommandList } from "@/components/ui/command"
import { directory, findContacts } from "@/lib/contacts"
import { RemyProvider } from "@/state"
import { ContactSearch, ContactsView } from "./contacts"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const address: MacContact = { id: "a", name: "José Paredes", organization: "Film Club", emails: ["JO@example.com"], phones: ["+1 (415) 555-0103"] }
const work: ContactWork = { app: "gmail", id: "1", name: "Jo", handle: "jo@example.com", title: "Friday plans", at: 1 }
const apps: ConnectedApp[] = ["gmail", "slack", "github", "outlook"].map(slug => ({ slug, name: slug, status: "connected" }))

it("joins unique mailboxes, never shared numbers, display names, ambiguous addresses or cross-app handles", () => {
  const other = { ...address, id: "b", emails: ["jo+work@example.com"] }
  const mail = [work, { ...work, id: "2", at: 2, app: "outlook" }]
  const people = directory([address, other], [...mail, ...["slack", "github"].map(app => ({ ...work, app, name: address.name }))], apps)
  expect(people).toHaveLength(4)
  expect(people[0].work.map(item => item.id)).toEqual(["2", "1"])
  expect(findContacts(people, "Jose club")).toHaveLength(2)
  expect(findContacts(people, "4155550103")).toHaveLength(2)
  expect(findContacts(people, "jo+work")).toMatchObject([{ id: "mac:b" }])
  const shared = directory([address, { ...address, id: "b" }], mail, apps)
  expect(shared).toHaveLength(3)
  expect(shared.filter(person => person.mac).every(person => !person.work.length)).toBe(true)
  expect(directory([], mail, [{ ...apps[0], status: "needs_auth" }])).toEqual([])
})

const cleanup: (() => void)[] = []
afterEach(() => {
  cleanup.splice(0).forEach(fn => fn())
  vi.useRealTimers()
})

function open() {
  let emit = (_: Inbound) => {}
  const sent: Outbound[] = []
  const client = new RemyClient({ send: message => sent.push(message), subscribe: fn => { emit = fn; return () => {} } })
  const push = (message: Inbound) => act(() => emit(message))
  const container = document.createElement("div")
  const root = createRoot(container)
  const opened = vi.fn((id: string) => client.contacts.select(id))
  client.start()
  push({ type: "connection", state: "online" })
  const feed = { type: "feed" as const, id: sent.find(m => m.type === "feed.get")!.id, contacts: [work], items: [] }
  push({ type: "apps", apps })
  const render = (query = "") => act(() => root.render(
    <RemyProvider client={client}>
      <Command><CommandList><ContactSearch query={query} openContacts={opened} fallback={<span>Ask Remy instead</span>} /></CommandList></Command>
      <ContactsView />
    </RemyProvider>
  ))
  render()
  cleanup.push(() => { act(() => root.unmount()); client.dispose() })
  const click = (label: string) => act(() => {
    const button = [...container.querySelectorAll("button")].find(button => button.textContent === label || button.getAttribute("aria-label") === label)
    expect(button, label).toBeTruthy()
    button!.click()
  })
  const requests = () => sent.filter(message => message.type === "contacts.mac")
  return { client, push, sent, feed, click, render, requests, opened, container }
}

const permission = (contacts_access: "off" | "ready" | "denied" | "restricted") => ({
  type: "settings" as const, settings: { apps: [], hotkey: "", contacts: contacts_access === "ready", contacts_access },
})

it("shows the repair for an existing denial without first asking again, and reads only after a grant", () => {
  const { push, sent, feed, click, requests, container } = open()
  push(permission("denied"))
  push(feed)
  expect(container.textContent).toContain("Mac Contacts access is off")
  expect(container.textContent).not.toMatch(/Show Mac Contacts|Connect Gmail/)
  expect(container.querySelector("[aria-label='Contact details']")).toBeNull()
  const before = sent.length
  click("System Settings")
  act(() => { window.dispatchEvent(new Event("focus")) })
  push(permission("denied"))
  expect(sent.slice(before)).toMatchObject([{ type: "contacts.open", how: "settings" }])
  push(permission("ready"))
  expect(requests()).toMatchObject([{ requestAccess: false }])
  push({ type: "contacts.mac", id: requests()[0].id, status: "ready", entries: [address] })
  expect(container.textContent).toContain(address.name)
  expect(container.textContent).not.toContain("System Settings")
})

it("retires an in-flight first read when permission changes before any cards arrive", () => {
  const { push, feed, requests, container } = open()
  push(permission("ready"))
  push(feed)
  push(permission("denied"))
  push({ type: "contacts.mac", id: requests()[0].id, status: "ready", entries: [address] })
  expect(container.textContent).toContain("Mac Contacts access is off")
  expect(container.textContent).not.toContain(address.name)
  expect(container.querySelector("[role=listbox]")?.hasAttribute("aria-activedescendant")).toBe(false)
})

it("keeps an unasked Mac distinct from a denied or restricted one in an empty directory", () => {
  const { push, feed, click, requests, container } = open()
  push({ type: "apps", apps: [apps[0]] })
  push({ ...feed, contacts: [] })
  push(permission("off"))
  expect(requests()).toEqual([])
  click("Show Mac Contacts")
  expect(requests()).toMatchObject([{ requestAccess: true }])
  push({ type: "contacts.mac", id: requests()[0].id, status: "denied" })
  expect(container.textContent).toContain("Open System Settings")
  push(permission("restricted"))
  expect(container.textContent).toContain("Mac Contacts access is restricted")
  expect(container.textContent).not.toMatch(/Show Mac Contacts|System Settings|Connect Gmail/)
  push(permission("off"))
  expect(container.textContent).toContain("Show Mac Contacts")
  expect(requests()).toHaveLength(1)
})

it("waits for a choice when the selected Mac card disappears, even if an app knows its address", () => {
  vi.useFakeTimers()
  const { push, feed, requests, sent, container } = open()
  push(permission("ready"))
  push(feed)
  push({ type: "contacts.mac", id: requests()[0].id, status: "ready", entries: [address] })
  const choose = () => act(() => { container.querySelector<HTMLElement>("[data-index]")!.click() })
  choose()
  expect(container.querySelector("h2")?.textContent).toBe(address.name)
  push({ type: "contacts.revoked" })
  push(permission("denied"))
  act(() => vi.advanceTimersByTime(500))
  expect(container.textContent).toContain("Choose a contact")
  expect(container.textContent).not.toContain(address.name)
  expect(sent.filter(m => m.type === "contacts.messages")).toEqual([])
  choose()
  expect(container.querySelector("h2")?.textContent).toBe(work.name)
  act(() => vi.advanceTimersByTime(500))
  expect(sent.filter(m => m.type === "contacts.messages")).toMatchObject([{ handle: work.handle }])
  expect(requests()).toHaveLength(1)
})

const recent = { ...work, id: "3", name: "Cy", handle: "cy@example.com", title: "Lunch", at: 2 }

function joined() {
  vi.useFakeTimers()
  const { push, sent, feed, click, requests, container } = open()
  const cards = (entries: MacContact[]) => push({ type: "contacts.mac", id: requests().at(-1)!.id, status: "ready", entries })
  const details = () => container.querySelector("[aria-label='Contact details'] h2")?.textContent
  const messages = () => sent.filter(m => m.type === "contacts.messages")
  const pick = (name: string) => act(() => { container.querySelector<HTMLElement>(`[data-index][aria-label^="${name}"]`)!.click() })
  const tick = (ms: number) => act(() => { vi.advanceTimersByTime(ms) })
  push(permission("ready"))
  push({ ...feed, contacts: [work, recent] })
  cards([address])
  return { push, click, requests, container, cards, details, messages, pick, tick }
}

it("keeps a selected Gmail contact through reorder but clears details when a shared address takes the card out of Gmail", () => {
  const { push, click, container, cards, details, messages, pick, tick } = joined()
  act(() => { container.querySelector<HTMLElement>("nav [title='gmail']")!.click() })
  expect(details()).toBe(recent.name)
  pick(address.name)
  push({ type: "feed", items: [], contacts: [{ ...work, at: 3 }, recent] })
  expect(container.querySelector("[data-index]")?.textContent).toContain(address.name)
  expect(details()).toBe(address.name)
  push({ type: "feed", items: [], contacts: [work, recent] })
  expect(details()).toBe(address.name)
  tick(119)
  click("Refresh Mac Contacts")
  cards([address, { ...address, id: "b", name: "Ben", phones: [] }])
  expect(container.querySelector("[data-index]")?.textContent).toContain(recent.name)
  expect(details()).toBeUndefined()
  tick(500)
  expect(messages()).toEqual([])
  pick(recent.name)
  expect(details()).toBe(recent.name)
  tick(119)
  expect(messages()).toEqual([])
  tick(1)
  expect(messages()).toMatchObject([{ handle: recent.handle }])
})

it("does not substitute another search hit on refresh or while Mac access is restored", () => {
  const { push, click, requests, container, cards, details, messages, pick, tick } = joined()
  act(() => {
    const input = container.querySelector<HTMLInputElement>("[aria-label='Find a contact']")!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "example")
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  pick(address.name)
  expect(details()).toBe(address.name)
  click("Refresh Mac Contacts")
  cards([])
  expect(container.textContent).toContain("Choose a contact")
  tick(120)
  expect(messages()).toEqual([])
  push(permission("denied"))
  push(permission("ready"))
  expect(requests().at(-1)).toMatchObject({ requestAccess: false })
  tick(120)
  expect(details()).toBeUndefined()
  cards([])
  tick(120)
  expect(details()).toBeUndefined()
  expect(messages()).toEqual([])
  pick(work.name)
  tick(120)
  expect(messages()).toMatchObject([{ handle: work.handle }])
})

it("asks only on demand, opens a command result in Contacts and never sends its fields back", () => {
  const { push, sent, feed, click, render, requests, opened, container } = open()
  push(feed)
  expect(requests()).toEqual([])
  click("Show Mac Contacts")
  const request = requests()[0]
  expect(request).toMatchObject({ requestAccess: true })
  push({ type: "contacts.mac", id: request.id, status: "ready", entries: [address, { ...address, id: "b", name: "李", emails: [] }] })
  expect(container.querySelector("h2")?.textContent).toBe("José Paredes")
  expect(container.textContent).toContain(work.title)
  render("李")
  const listed = container.querySelector("[cmdk-list]")!.textContent!
  expect(listed.indexOf("李")).toBeLessThan(listed.indexOf("Ask Remy instead"))
  act(() => container.querySelector<HTMLElement>("[cmdk-item]")!.click())
  expect(opened).toHaveBeenCalledTimes(1)
  expect(container.querySelector("h2")?.textContent).toBe("李")
  click("Pin contact")
  expect(container.textContent).toContain("Pinned")
  click("Refresh Mac Contacts")
  expect(requests()[1]).toMatchObject({ requestAccess: false })
  push({ type: "contacts.revoked" })
  push({ type: "contacts.mac", id: requests()[1].id, status: "ready", entries: [address] })
  expect(container.textContent).not.toContain(address.name)
  expect(container.textContent).toContain("System Settings")
  expect(container.textContent).toContain(work.title)
  expect(JSON.stringify(sent)).not.toMatch(/José|Film Club|555-0103|JO@example|李/)
})

it("doesn't say Recent is empty while his apps are still being read", () => {
  const { client, push, feed, container } = open()
  act(() => client.contacts.keep([{ id: "s", name: "Ana Ruiz", emails: [], phones: [] } as never]))
  push({ ...feed, contacts: [], reading: ["gmail"] })
  expect(container.textContent).not.toContain("No contacts yet")
  push({ type: "feed", items: [], contacts: [], reading: [] })
  expect(container.textContent).toContain("No contacts yet")
  push({ type: "feed", items: [], contacts: [], reading: ["gmail"] })
  expect(container.textContent).not.toContain("No contacts yet")
  act(() => { client["set"]({ errors: { ...client.state.errors, "load-feed": "Timed out" } }) })
  expect(container.textContent).toContain("No contacts yet")
})

it("ignores old replies after a timeout, retry and account change", () => {
  vi.useFakeTimers()
  const { push, feed, click, requests, container } = open()
  click("Show Mac Contacts")
  act(() => vi.advanceTimersByTime(60_000))
  expect(container.textContent).toContain("Couldn’t read")
  click("Show Mac Contacts")
  const reply = { type: "contacts.mac" as const, status: "ready" as const, entries: [address] }
  push({ ...reply, id: requests()[0].id })
  expect(container.textContent).not.toContain(address.name)
  push({ type: "connection", state: "offline" })
  push({ type: "connection", state: "online" })
  push({ type: "snapshot.clear" })
  push(feed)
  push({ ...reply, id: requests()[1].id })
  expect(container.textContent).not.toContain(address.name)
  expect(container.textContent).not.toContain(work.title)
})

it("clears local and connected data on account change even when both replies arrive late", () => {
  const { push, feed, click, requests, container } = open()
  click("Show Mac Contacts")
  push({ type: "snapshot.clear" })
  push({ type: "apps", apps })
  push(feed)
  push({ type: "contacts.mac", id: requests()[0].id, status: "ready", entries: [address] })
  expect(container.textContent).not.toContain(address.name)
  expect(container.textContent).not.toContain(work.title)
})

it("does not resurrect an old mailbox when another one connects", () => {
  const { push, feed, container } = open()
  push(feed)
  expect(container.textContent).toContain(work.title)
  push({ type: "apps", apps: [] })
  push({ type: "apps", apps: [{ ...apps[0], account: "other@example.com" }] })
  expect(container.textContent).not.toContain(work.title)
})
