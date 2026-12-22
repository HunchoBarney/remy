// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Inbound } from "@/bridge/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { MockWork } from "@/work/mock"
import { WorkProvider, WorkStore } from "@/work/store"
import { Bar } from "./bar"
import { Issues } from "./code/issues"
import { Devices } from "./device"
import { People } from "./person"
import { Route } from "./route"
import { Settings } from "./settings"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
let root: Root | undefined
const source = new MockWork("live")
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = "" })

async function open(Area: typeof People, ...messages: object[]) {
  let push: (message: Inbound) => void = () => {}
  const client = new RemyClient({ send: vi.fn(), subscribe: (l) => { push = l; return () => {} } })
  client.start()
  const el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  await act(async () => root!.render(<TooltipProvider><RemyProvider client={client}><WorkProvider store={new WorkStore(source)}><Area route={new Route()} /></WorkProvider></RemyProvider></TooltipProvider>))
  await act(async () => { for (const message of [{ type: "connection", state: "online" }, ...messages]) push(message as Inbound) })
  return { el, client, part: (title: string) => el.querySelector(`section[aria-label="${title}"]`)?.textContent }
}

it("finds what someone needs by the address they wrote from, whatever he calls them", async () => {
  const { client, el, part } = await open(People,
    { type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected" }] },
    { type: "feed", items: [{ id: "f1", app: "gmail", kind: "reply", from: { name: "Linda Kang", handle: "linda@example.com" }, title: "Dinner on Sunday?", at: Date.now() }] })
  await act(async () => client.contacts.set({ status: "ready", mac: [{ id: "m", name: "O'Mum", organization: "", emails: ["Linda@example.com"], phones: [] }] }))
  expect(el.querySelector("h2")?.textContent).toBe("O'Mum")
  expect(part("Needs you")).toContain("Dinner on Sunday?")
})

it("lists under a computer only the projects and work that are on it", async () => {
  const { el, part } = await open(Devices, { type: "devices", devices: [{ id: "mac", kind: "mac", name: "Mac", online: true, this: true }, { id: "pc", kind: "windows", name: "PC", online: true }] })
  expect(part("Projects")).toContain("gaze-voice")
  expect(part("Coding")).toContain("Reconnect at once")
  await act(async () => [...el.querySelectorAll("nav button")].find((b) => b.textContent!.includes("PC"))!.dispatchEvent(new MouseEvent("click", { bubbles: true })))
  await vi.waitFor(() => expect(part("Projects")).toBe("ProjectsremyC:\\Code\\remymain"))
  expect(part("Coding")).toBeUndefined()
})

const linda = { name: "Linda Kang", handle: "linda@example.com" }
const open3 = [
  { id: "f1", app: "gmail", kind: "reply", from: linda, title: "Dinner on Sunday?", at: Date.now() },
  { id: "f2", app: "gmail", kind: "promised", from: linda, title: "Send Linda the photos", at: Date.now(), chip: "said today" },
  { id: "f3", app: "gmail", kind: "waiting", from: linda, title: "Which flight are you on?", at: Date.now(), chip: "no reply 3 d" },
]

it("tells apart what someone needs, what he promised them and what they owe him", async () => {
  const { part } = await open(People,
    { type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected" }] },
    { type: "feed", items: open3, contacts: [{ id: "f1", app: "gmail", name: "Linda Kang", handle: "linda@example.com", title: "Dinner on Sunday?", at: Date.now() }] })
  expect(part("Needs you")).toMatch(/Dinner on Sunday\?/)
  expect(part("Needs you")).not.toMatch(/photos|flight/)
  expect(part("You promised")).toContain("Send Linda the photos")
  expect(part("Waiting on Linda")).toContain("Which flight are you on?")
})

it("shows beside his to-dos what he promised and what others owe him", async () => {
  const { part } = await open(({ route }) => <Issues todos route={route} container={null} />, { type: "feed", items: open3 })
  expect(part("You promised")).toContain("Send Linda the photos")
  expect(part("Waiting on others")).toContain("Which flight are you on?")
  expect(document.body.textContent).not.toContain("Dinner on Sunday?")
})

const press = (el: ParentNode, text: string) => act(async () => { [...el.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent)!.includes(text))!.click() })
const notion = { type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected" }, { slug: "notion", name: "Notion", status: "needs_auth", stopped_at: Date.now() }] }

it("says on Account which app stopped, and leads to it", async () => {
  const { el, part } = await open(Settings, notion, { type: "settings", settings: { account: { name: "Karanvir Kang", home: "Home", mac: "Mac" }, apps: [{ app: "Calendar", granted: true }, { app: "Microphone", granted: false }] } })
  await vi.waitFor(() => expect(part("This home")).toContain("AppsNotion stopped"))
  expect(part("This home")).toContain("Permissions1 of 2 allowed")
  await press(el.querySelector('section[aria-label="This home"]')!, "Notion stopped")
  expect(el.querySelector("h1")?.textContent).toBe("Apps")
})

it("keeps a stopped app to one button, with reconnecting behind it", async () => {
  const { el } = await open(({ route }) => <Bar route={route} search={() => {}} stop={() => {}} dock={false} setDock={() => {}} />, notion)
  await press(el, "Notion stopped")
  expect(document.querySelector('[aria-label^="Reconnect Notion"]')).not.toBeNull()
  await press(document, "Hide Notion")
  expect(el.textContent).not.toContain("Notion stopped")
})

it("shows meetings named after someone, what Remy remembers and what it did for them", async () => {
  const day = 86_400_000, now = Date.now()
  const { client, el, part } = await open(People,
    { type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected" }] },
    { type: "feed", items: [], contacts: [] })
  await act(async () => client.contacts.set({ status: "ready", mac: [{ id: "m", name: "Mike Alvarez", organization: "", emails: ["mike@example.com"], phones: [] }] }))
  await act(async () => (client as unknown as { set: (state: object) => void }).set({ facts: [{ id: "k1", kind: "about", text: "Mike prefers texts", at: now, source: "saved" }], calendar: { calendars: [], events: [{ id: "e1", calendar: "c", title: "Call Mike back", start: now + day, end: now + day + 1 }, { id: "e2", calendar: "c", title: "Site visit", start: now - day, end: now - day + 1, attendees: [{ name: "Mike", email: "mike@example.com" }] }] } }))
  expect(el.querySelector("h2")?.textContent).toBe("Mike Alvarez")
  expect(part("Coming up")).toContain("Call Mike back")
  expect(part("Met lately")).toContain("Site visit")
  expect(part("With Remy")).toMatch(/Mike/)
  expect(part("Notes")).toContain("Mike prefers texts")
  expect(el.textContent!.split("Mike prefers texts")).toHaveLength(2)
})
