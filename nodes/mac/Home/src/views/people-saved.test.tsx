// @vitest-environment happy-dom
import { act, Activity } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { savedPeople } from "@/bridge/saved-people"
import { clearing } from "@/bridge/snapshot"
import type { ConnectedApp, ContactWork, Inbound, Outbound } from "@/bridge/types"
import { RemyProvider } from "@/state"
import { ContactsView } from "./contacts"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const apps: ConnectedApp[] = [{ slug: "outlook", name: "Outlook", status: "connected" }]
const mail = (name: string, title: string, ago: number): ContactWork => {
  const handle = name.split(" ")[0].toLowerCase() + "@example.com"
  return { app: "outlook", id: `outlook:k:${handle}`, name, handle, title, at: Date.now() - ago }
}
const cards = [{ id: "a", name: "Ana Ruiz", organization: "Film Club", emails: ["ana@example.com"], phones: ["+1 (415) 555-0103"] }]

function start() {
  let emit = (_: Inbound) => {}
  const sent: Outbound[] = []
  const client = new RemyClient({ send: message => sent.push(message), subscribe: fn => { emit = fn; return () => {} } })
  client.start()
  const push = (message: Inbound) => act(() => emit(message))
  const online = () => {
    push({ type: "connection", state: "online" })
    push({ type: "apps", id: sent.filter(m => m.type === "apps.list").at(-1)!.id, apps } as Inbound)
  }
  const readMac = (entries = cards) => {
    act(() => client.contacts.readMac(false))
    push({ type: "contacts.mac", id: sent.filter(m => m.type === "contacts.mac").at(-1)!.id, status: "ready", entries })
  }
  const readMail = (contacts: ContactWork[]) => {
    act(() => client.contacts.set({ meetings: { rows: [], state: "ready", at: Date.now() } }))
    push({ type: "feed", id: sent.filter(m => m.type === "feed.get").at(-1)!.id!, contacts, items: [] })
  }
  return { client, push, online, readMac, readMail, sent }
}

function show(client: RemyClient, keeps = true, tools?: () => null) {
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  const draw = (mode: "visible" | "hidden") => act(() => root.render(<RemyProvider client={client}><Activity mode={mode}><ContactsView keeps={keeps} tools={tools} /></Activity></RemyProvider>))
  draw("visible")
  cleanup.push(() => { act(() => root.unmount()); container.remove() })
  const rows = () => [...container.querySelectorAll("[data-index]")].map(row => row.textContent!)
  const page = () => container.querySelector<HTMLElement>("[aria-label='Contact details']")!
  const button = (label: string) => [...container.querySelectorAll("button")].find(one => (one.getAttribute("aria-label") ?? one.textContent) === label)
  const click = (name: string) => act(() => [...container.querySelectorAll<HTMLElement>("[data-index]")].find(row => row.textContent!.includes(name))!.click())
  const find = (words: string) => act(() => {
    const field = container.querySelector("input")!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, words)
    field.dispatchEvent(new Event("input", { bubbles: true }))
  })
  return { container, rows, page, button, click, find, draw }
}
const off = (button?: HTMLButtonElement) => button!.disabled || Boolean(button!.closest("fieldset")?.disabled)

const cleanup: (() => void)[] = []
beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse("2026-12-20T17:00:00Z") })
  localStorage.clear()
  window.webkit = { messageHandlers: { remy: { postMessage: () => {} } } }
  window.remyHomeKey = "home-a"
  const last = start()
  savedPeople(last.client)
  last.online()
  last.readMac()
  last.readMail([mail("Cleo Park", "Friday plans", 1000), mail("Dev Shah", "The lease", 90_000_000)])
  vi.advanceTimersByTime(1000)
  vi.clearAllTimers()
  clearing.clear()
  vi.setSystemTime(Date.now() + 43_200_000)
})
afterEach(() => {
  cleanup.splice(0).forEach(fn => fn())
  vi.clearAllTimers()
  clearing.clear()
  vi.useRealTimers()
  delete window.webkit
  delete window.remyHomeKey
})

it("opens with saved names and addresses to look at and search, and nothing to press until they are read again", () => {
  const { client, sent } = start()
  const { container, rows, page, button, click, find } = show(client)
  expect(rows()).toEqual(["CPCleo Parkcleo@example.com", "DSDev Shahdev@example.com"])
  expect(container.querySelector("[role=listbox] h3")).toBeNull()
  click("Dev Shah")
  expect(page().querySelector("h2")?.textContent).toBe("Dev Shah")
  expect(page().textContent).toContain("dev@example.com")
  expect(off(button("Email"))).toBe(true)
  expect(off(button("Pin contact"))).toBe(true)
  expect([...page().querySelectorAll("button")].filter(one => !off(one)).map(one => one.getAttribute("aria-label"))).toEqual(["Copy dev@example.com"])
  find("ana@")
  expect(rows()).toEqual(["ARAna Ruizana@example.com"])
  act(() => vi.advanceTimersByTime(5000))
  expect(JSON.stringify(sent)).not.toMatch(/ana@|cleo@|dev@/)
})

it("fills rows in where they are, keeps who he is reading, and takes headings once he has been elsewhere", () => {
  const home = start()
  const { container, rows, page, button, click, draw } = show(home.client)
  click("Dev Shah")
  const [cleo, dev] = container.querySelectorAll("[data-index]")
  home.online()
  home.readMac()
  expect(rows()[1]).toBe("DSDev Shahdev@example.com")
  home.readMail([mail("Eve Lund", "Lunch", 500), mail("Cleo Park", "Friday plans", 43_201_000), mail("Dev Shah", "The lease", 133_200_000)])
  expect([...container.querySelectorAll("[data-index]")]).toEqual(expect.arrayContaining([cleo, dev]))
  expect(cleo.textContent).toContain("Friday plans")
  expect(dev.textContent).toContain("The lease")
  expect(page().querySelector("h2")?.textContent).toBe("Dev Shah")
  expect(off(button("Email"))).toBe(false)
  expect(off(button("Pin contact"))).toBe(false)
  expect(rows()[2]).toContain("Eve Lund")

  home.push({ type: "settings", settings: { contacts: true } } as never)
  expect(rows().map(row => row.slice(2, 5))).toEqual(["Cle", "Dev", "Eve"])
  expect(container.querySelector("[role=listbox] h3")).toBeNull()
  draw("hidden")
  draw("visible")
  expect(rows().map(row => row.slice(2, 5))).toEqual(["Eve", "Cle", "Dev"])
  expect(page().querySelector("h2")?.textContent).toBe("Dev Shah")
  expect([...container.querySelectorAll("[role=listbox] h3")].map(head => head.textContent)).toContain("Today")
})

it("never offers to change someone in the moment before they are read again", () => {
  const home = start()
  const tools = vi.fn(() => null)
  const { click, find } = show(home.client, true, tools)
  find("ana@")
  click("Ana Ruiz")
  home.online()
  act(() => home.client.contacts.set({ sent: { rows: [], state: "loading", at: 0 } }))
  expect(tools).not.toHaveBeenCalled()
  home.readMac()
  expect(tools).toHaveBeenCalled()
})

it("keeps everyone in his place in All too, with anyone new at the end", () => {
  const home = start()
  const { container, rows } = show(home.client)
  act(() => container.querySelector<HTMLElement>("nav [title=All]")!.click())
  const names = () => rows().map(row => row.slice(2, 5))
  expect(names()).toEqual(["Ana", "Cle", "Dev"])
  home.readMac([...cards, { ...cards[0], id: "b", name: "Bea Cole", emails: ["bea@example.com"] }])
  expect(names()).toEqual(["Ana", "Cle", "Dev", "Bea"])
  act(() => home.client.contacts.pin(savedPeople(home.client).snapshot().people.find(person => person.name === "Bea Cole")!))
  expect(names()).toEqual(["Ana", "Cle", "Dev", "Bea"])
  expect(container.querySelector("[role=listbox] h3")).toBeNull()
})

it("opens on everyone when nobody saved is recent", () => {
  localStorage.clear()
  const last = start()
  savedPeople(last.client)
  last.online()
  last.readMac()
  act(() => vi.advanceTimersByTime(1000))
  const now = Date.now()
  vi.clearAllTimers()
  vi.setSystemTime(now)
  clearing.clear()
  const { container, rows } = show(start().client)
  expect(rows()).toEqual(["ARAna Ruizana@example.com"])
  expect(container.textContent).not.toContain("No contacts yet")
})

it("goes to everyone once nobody he had in Recent is still there", () => {
  const home = start()
  const { container, rows } = show(home.client)
  expect(rows()).toHaveLength(2)
  home.online()
  home.readMac()
  home.readMail([])
  expect(rows().map(row => row.slice(2, 5))).toEqual(["Ana"])
  expect(container.textContent).not.toContain("No contacts yet")
})

it("says why the rest is missing while offline", () => {
  const home = start()
  const { container, rows, page } = show(home.client)
  home.push({ type: "connection", state: "offline" })
  expect(rows()).toHaveLength(2)
  expect(page().textContent).toContain("The rest shows once you’re back online")
  expect(container.textContent).not.toContain("No contacts yet")
})

it("empties at sign-out, and shows nobody saved where People doesn't keep them", () => {
  const home = start()
  const { container } = show(home.client)
  expect(container.textContent).toContain("Cleo Park")
  home.push({ type: "snapshot.clear" })
  expect(container.textContent).not.toMatch(/Cleo Park|dev@/)
  expect(show(start().client, false).rows()).toEqual([])
})
