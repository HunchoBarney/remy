// @vitest-environment happy-dom
import { act, useState } from "react"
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
import { HomeArea, HomeSide } from "./home"
import { People } from "./person"
import { Route } from "./route"
import { Settings } from "./settings"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
vi.mock("@number-flow/react", () => ({ default: ({ value }: { value: number }) => value }))
delete (Element.prototype as Partial<Element>).animate
let root: Root | undefined
const source = new MockWork("live")
let using = source
const close = () => { act(() => root?.unmount()); document.body.innerHTML = ""; localStorage.clear() }
afterEach(close)

async function open(Area: typeof People, ...messages: object[]) {
  let push: (message: Inbound) => void = () => {}
  const client = new RemyClient({ send: vi.fn(), subscribe: (l) => { push = l; return () => {} } })
  client.start()
  const el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  await act(async () => root!.render(<TooltipProvider><RemyProvider client={client}><WorkProvider store={new WorkStore(using)}><Area route={new Route()} /></WorkProvider></RemyProvider></TooltipProvider>))
  await act(async () => { for (const message of [{ type: "connection", state: "online" }, ...messages]) push(message as Inbound) })
  return { el, client, part: (title: string) => el.querySelector(`section[aria-label="${title}"]`)?.textContent }
}

it("finds what someone needs by the address they wrote from, whatever he calls them", async () => {
  const { client, el, part } = await open(People,
    { type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected" }] },
    { type: "feed", items: [{ id: "f1", app: "gmail", kind: "reply", from: { name: "Linda Kang", handle: "linda@example.com" }, title: "Dinner on Sunday?", at: Date.now() }] })
  vi.spyOn(client.contacts, "snapshot").mockReturnValue({ ...client.contacts.snapshot(), status: "ready", mac: [{ id: "m", name: "O'Mum", organization: "", emails: ["Linda@example.com"], phones: [] }] })
  await act(async () => client.contacts.pin("mac:m"))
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

const homeAt = (page?: string) => function Page() {
  const [route] = useState(() => new Route({ area: "home", page }))
  return <><HomeSide route={route} /><main><HomeArea route={route} container={null} /></main></>
}
const gmail = { type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected" }] }
const mail = (n: number, more = {}) => ({ id: "f" + n, app: "gmail", kind: "reply", from: { name: "Person " + n }, title: "Question " + n, at: Date.now() - n, ...more })

it("counts what waits on him the same in the sidebar, on Home and on the Needs you page, and shows Remy's draft on both", async () => {
  const feed = { type: "feed", items: [mail(1, { draft: "Yes, Tuesday works." }), mail(2, { kind: "promised", reply_expected: false }), mail(3, { kind: "waiting" }), mail(4, { app: "github", kind: "review", bundle: "github" })] }
  const requests = source.read().requests.length
  expect(requests).toBeGreaterThan(0)
  for (const page of [undefined, "needs"]) {
    const { el } = await open(homeAt(page), gmail, feed)
    const main = el.querySelector("main")!
    const counted = [...el.querySelectorAll("[role=navigation] button")].find((b) => b.textContent!.startsWith("Needs you"))!
    expect(counted.textContent).toBe("Needs you" + (requests + 2))
    if (!page) expect(main.textContent).toContain(requests + 2 + " total")
    else {
      expect(main.querySelector('[aria-label="Direction"]')?.textContent).toBe(`For you ${requests + 2}Waiting on others 1`)
      const cards = [...main.querySelectorAll("article")]
      expect(cards).toHaveLength(requests)
      expect(cards.at(-1)!.compareDocumentPosition(main.querySelector("[data-item]")!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
      expect(main.querySelectorAll("[data-item]")).toHaveLength(2)
    }
    const row = main.querySelector('[data-item="f1"]')!
    expect(row.textContent).toContain("↳ Draft Yes, Tuesday works.")
    expect(row.textContent).toContain("Review")
    close()
  }
})

it("says nothing needs him only once everything was read and no card waits", async () => {
  const says = async (from: MockWork, ...messages: object[]) => {
    using = from
    const { el } = await open(homeAt("needs"), ...messages).finally(() => { using = source })
    const text = el.querySelector("main")!.textContent!
    close()
    return /Nothing needs you|No items to show/.test(text)
  }
  const none = new MockWork("empty")
  expect(await says(none, gmail)).toBe(false)
  expect(await says(none, gmail, { type: "feed", items: [], partial: ["gmail"] })).toBe(false)
  expect(await says(source, gmail, { type: "feed", items: [] })).toBe(false)
  expect(await says(none, gmail, { type: "feed", items: [] })).toBe(true)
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
