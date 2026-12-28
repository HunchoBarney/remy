// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Inbound, Outbound } from "@/bridge/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { Shell } from "@/shell"
import { RemyProvider } from "@/state"
import "@/views/contacts"

vi.mock("@/views/settings", () => ({ SettingsView: () => null }))
vi.mock("@/views/home", () => ({ Home: () => null }))
vi.mock("@/components/home-dither", () => ({ HomeDither: () => null }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate

const unmounts: (() => void)[] = []
afterEach(() => {
  unmounts.splice(0).forEach((unmount) => unmount())
  vi.restoreAllMocks()
})

const key = (key: string, metaKey = false) => act(() => {
  document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, metaKey, bubbles: true, cancelable: true }))
})

it("selects a matching contact first in ⌘K, beside matching Inbox threads and Ask, and opens it on Enter", async () => {
  let receive: (message: Inbound) => void = () => {}
  const sent: Outbound[] = []
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (listener) => { receive = listener; return () => {} } })
  client.start()
  const push = (message: Inbound) => act(() => receive(message))
  push({ type: "connection", state: "online" })
  push({ type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected" }] })
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  act(() => root.render(<TooltipProvider><RemyProvider client={client}><Shell native={false} /></RemyProvider></TooltipProvider>))
  unmounts.push(() => { act(() => root.unmount()); el.remove(); client.dispose() })
  const thread = { id: `gmail:${"a".repeat(64)}:message`, app: "gmail", at: 1, title: "Which weekend works for the cabin?", name: "Jordan Park", handle: "jordan@example.test", kind: "waiting" as const }
  push({ type: "feed", id: sent.filter((m) => m.type === "feed.get").at(-1)!.id, items: [{ ...thread, from: { name: "Jordan Park" } }], contacts: [thread] } as Inbound)
  key("k", true)
  const input = document.querySelector<HTMLInputElement>("[cmdk-input]")!
  act(() => {
    input.focus()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Jordan")
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  const labels = [...document.querySelectorAll<HTMLElement>("[cmdk-item]")].map((item) => item.textContent?.trim())
  expect(labels[0]).toContain("Jordan Park")
  expect(labels).toContain(thread.title)
  expect(labels.at(-1)).toBe("Ask Remy “Jordan”")
  await act(async () => key("Enter"))
  await vi.waitFor(() => expect(el.querySelector("main h2")?.textContent).toBe("Jordan Park"))
  expect(sent.some((m) => m.type === "request")).toBe(false)
})

it("finds someone only met in his calendar from ⌘K, without People having been opened", async () => {
  let receive: (message: Inbound) => void = () => {}
  const sent: Outbound[] = []
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (listener) => { receive = listener; return () => {} } })
  client.start()
  const push = (message: Inbound) => act(() => receive(message))
  push({ type: "connection", state: "online" })
  push({ type: "features", types: ["core.v1"] })
  push({ type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected" }, { slug: "googlecalendar", name: "Google Calendar", status: "connected" }] })
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  act(() => root.render(<TooltipProvider><RemyProvider client={client}><Shell native={false} /></RemyProvider></TooltipProvider>))
  unmounts.push(() => { act(() => root.unmount()); el.remove(); client.dispose() })
  key("k", true)
  const input = document.querySelector<HTMLInputElement>("[cmdk-input]")!
  act(() => {
    input.focus()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Priya")
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  const asked = () => sent.filter((m) => m.type === "calendar.get" && m.id.startsWith("contacts-meetings-"))
  await vi.waitFor(() => expect(asked()).toHaveLength(2), { timeout: 5000 })
  const { id, from, to } = asked().at(-1) as Extract<Outbound, { type: "calendar.get" }>
  const event = { id: "standup", calendar: "cal", title: "Standup", start: from + 3_600_000, end: from + 7_200_000, attendees: [{ name: "Priya Shah", email: "priya@acme.co" }] }
  push({ type: "calendar", id, from, to, calendars: [{ id: "cal", name: "Work", source: "googlecalendar", color: "", writable: true, shown: true }], events: [event] } as Inbound)
  await vi.waitFor(() => expect([...document.querySelectorAll("[cmdk-item]")].map((item) => item.textContent).join()).toContain("Priya Shah"), { timeout: 5000 })
}, 20_000)

it("updates People results in an open search and cannot select a retired mailbox's suggestion", async () => {
  let receive: (message: Inbound) => void = () => {}
  const client = new RemyClient({ send: () => {}, subscribe: listener => { receive = listener; return () => {} } })
  client.start()
  const apps = [{
    slug: "gmail", name: "Gmail", status: "connected" as const,
    accounts: ["a", "b"].map(key => ({ key, account: key + "@owner.example.test", status: "connected" as const })),
  }]
  act(() => {
    receive({ type: "connection", state: "online" })
    receive({ type: "apps", apps })
  })
  const a = { id: "gmail:a:thread", app: "gmail", at: 1, title: "Synthetic thread A", name: "cedar.a@example.test", handle: "cedar.a@example.test" }
  const b = { id: "gmail:b:thread", app: "gmail", at: 2, title: "Synthetic thread B", name: "Cedar Bravo", handle: "cedar.b@example.test" }
  const names = [{ ...a, name: "Cedar Alpha" }]
  client.contacts.update([a], names)
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  act(() => root.render(<TooltipProvider><RemyProvider client={client}><Shell native={false} /></RemyProvider></TooltipProvider>))
  unmounts.push(() => { act(() => root.unmount()); el.remove(); client.dispose() })
  key("k", true)
  const input = document.querySelector<HTMLInputElement>("[cmdk-input]")!
  act(() => {
    input.focus()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Cedar")
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  const people = () => [...document.querySelectorAll('[cmdk-item][data-value^="contact "]')].map(row => row.querySelector("span")?.textContent)
  expect(people()).toEqual(["Cedar Alpha"])
  act(() => client.contacts.update([a, b], names))
  expect(people().sort()).toEqual(["Cedar Alpha", "Cedar Bravo"])
  act(() => {
    client.contacts.inventory(apps, [{ ...apps[0], accounts: apps[0].accounts.slice(1) }], { slug: "gmail", mailKey: "a" })
    client.contacts.update([a, b], names)
  })
  expect(people()).toEqual(["Cedar Bravo"])
  await vi.waitFor(() => expect(document.querySelector("[cmdk-item][data-selected=true]")?.textContent).toContain("Cedar Bravo"))
  await act(async () => key("Enter"))
  await vi.waitFor(() => expect(el.querySelector("main h2")?.textContent).toBe("Cedar Bravo"))
  expect(client.contacts.snapshot().focus?.id).toBe("email:cedar.b@example.test")
})
