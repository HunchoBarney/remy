// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Bridge, Inbound } from "@/bridge/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { ChosenShell, loadChosen } from "./chosen"
import { viewOf } from "./native"
import { useWindowRoute } from "./nav"
import type { Route } from "./route"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
vi.mock("@/lib/dither", () => ({ useDither: () => false }))
vi.mock("@/components/details", () => ({ DetailHost: () => null }))
vi.mock("@/views/home", () => ({ Home: () => null }))
vi.mock("@/shell", () => ({ Shell: () => <p>today</p> }))

let root: Root | undefined
const posted: { type: string; view?: string | null; revision?: number | null; thread?: string }[] = []
beforeEach(() => { localStorage.clear(); posted.length = 0; vi.stubGlobal("webkit", { messageHandlers: { remy: { postMessage: (m: typeof posted[number]) => posted.push(m) } } }) })
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; vi.unstubAllGlobals() })

async function open() {
  const listeners = new Set<(m: Inbound) => void>(), sent: { type: string }[] = []
  const bridge: Bridge = { send: (m) => { sent.push(m) }, subscribe: (l) => { listeners.add(l); return () => { listeners.delete(l) } } }
  const client = new RemyClient(bridge)
  client.start()
  const el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  await act(async () => root!.render(<TooltipProvider><RemyProvider client={client}><ChosenShell bridge={bridge} native /></RemyProvider></TooltipProvider>))
  const push = (message: object) => act(async () => { listeners.forEach((l) => l(message as Inbound)); await vi.dynamicImportSettled() })
  const online = async (types: string[]) => { await push({ type: "connection", state: "online" }); await push({ type: "features", types }) }
  const shown = () => (el.querySelector("[data-shell=next]") ? "new" : el.textContent!.includes("today") ? "today" : "nothing")
  return { el, sent, push, online, shown }
}

it("keeps today's app and asks nothing new of a brain without the core", async () => {
  const { sent, online, shown } = await open()
  await online(["bots.v1"])
  expect(shown()).toBe("today")
  expect(sent.filter((m) => m.type.startsWith("core."))).toEqual([])
})

it("opens the new app when the brain has the core, starts there next time, and goes back when it is switched off", async () => {
  const first = await open()
  await first.online(["core.v1"])
  await vi.waitFor(() => expect(first.shown()).toBe("new"), 5000)
  expect(first.sent).toContainEqual(expect.objectContaining({ type: "core.get", query: { op: "open" } }))
  act(() => root!.unmount())
  const second = await open()
  await second.push({ type: "connection", state: "offline" })
  expect(second.shown()).toBe("new")
  await second.online(["bots.v1"])
  expect(second.shown()).toBe("today")
})

it("still asks for a yes to what today's Remy is waiting on, and goes where the Mac sends it", async () => {
  const { el, push, online } = await open()
  await online(["core.v1"])
  await vi.waitFor(() => expect(el.querySelector("[aria-label='Search'],header")).toBeTruthy(), 5000)
  await push({ type: "confirm", id: "c1", kind: "send", action: "Send an email to Dana", expires_at: Date.now() + 60_000 })
  expect(el.querySelector("nav[aria-label=Areas] [aria-label=Home]")!.textContent).toBe("1Home")
  await act(async () => { window.dispatchEvent(new CustomEvent("remy:navigate", { detail: { type: "navigate", view: "activity", revision: 7 } })) })
  expect(posted.filter((m) => m.type === "view.rendered").at(-1)).toEqual({ type: "view.rendered", view: "activity", revision: 7 })
})

it("stops today's coding tasks too, and opens today's Chat for what a screen of today's asked", async () => {
  const post = vi.fn((_: { command: { type: string } }) => Promise.reject(new Error("Unavailable")))
  vi.stubGlobal("webkit", { messageHandlers: { remy: { postMessage: (m: typeof posted[number]) => posted.push(m) }, remyCode: { postMessage: post } } })
  const { el, sent, online } = await open()
  await online(["core.v1"])
  await vi.waitFor(() => expect(el.querySelector("header")).toBeTruthy(), 5000)
  await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: ".", metaKey: true, bubbles: true, cancelable: true })) })
  expect(post.mock.calls.map(([request]) => request.command.type)).toContain("stopAll")
  expect(sent).toContainEqual(expect.objectContaining({ type: "stop" }))
  await act(async () => { window.dispatchEvent(new CustomEvent("remy:navigate", { detail: { type: "navigate", view: "chat", revision: 8 } })) })
  expect(el.querySelector("h1")!.textContent).toBe("Earlier chats")
})

it("starts another home with nothing he typed in the last one", async () => {
  const { el, sent, push, online } = await open()
  const connect = async () => {
    await online(["core.v1"])
    const { id } = sent.filter((m) => (m as { query?: { op: string } }).query?.op === "open").at(-1) as unknown as { id: string }
    await push({ type: "core", id, revision: 1, changes: [{ kind: "agent", object: { kind: "remy", id: "remy", name: "Remy", instructions: "", avatar: 0, revision: 1, tools: "all", connections: "all" } }] })
  }
  await vi.waitFor(async () => { await connect(); expect(el.querySelector("header")).toBeTruthy() }, 5000)
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "n", metaKey: true, bubbles: true })) })
  const box = () => el.querySelector<HTMLTextAreaElement>("main textarea")!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), "Only for the first home")
    box().dispatchEvent(new Event("input", { bubbles: true }))
  })
  expect(box().value).toBe("Only for the first home")
  await push({ type: "connection", state: "offline" })
  await push({ type: "snapshot.clear" })
  await connect()
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "n", metaKey: true, bubbles: true })) })
  expect(box().value).toBe("")
})

it("tells the Mac only about places it knows", () => {
  expect([viewOf({ area: "home" }), viewOf({ area: "home", page: "chat", id: "t" }), viewOf({ area: "home", page: "needs" }), viewOf({ area: "mail" }), viewOf({ area: "settings" })]).toEqual(["home", "chat", null, "inbox", "settings"])
})

it("opens the conversation a notification is about, also while the shared record is still loading", async () => {
  const { el, sent, push, online } = await open()
  await online(["core.v1"])
  await vi.waitFor(() => expect(el.querySelector("header")).toBeTruthy(), 5000)
  const press = (detail: object) => act(async () => { window.dispatchEvent(new CustomEvent("remy:navigate", { detail: { type: "navigate", view: "home", needs: true, revision: 9, ...detail } })) })
  const last = () => posted.filter((m) => m.type === "view.rendered").at(-1)
  await press({ thread: "t1" })
  expect(el.querySelector("h1")!.textContent).toBe("Needs you")
  const { id } = sent.filter((m) => (m as { query?: { op: string } }).query?.op === "open").at(-1) as unknown as { id: string }
  await push({ type: "core", id, revision: 1, changes: [
    { kind: "agent", object: { kind: "remy", id: "remy", name: "Remy", instructions: "", avatar: 0, revision: 1, tools: "all", connections: "all" } },
    { kind: "thread", object: { id: "t1", title: "Kitchen quote", agent: "remy", created_at: 1, updated_at: 1, revision: 1 } }] })
  expect(last()).toEqual({ type: "view.rendered", view: "chat", revision: 9, thread: "t1" })
  await press({})
  expect(last()).toEqual({ type: "view.rendered", view: "", revision: 9 })
  expect(el.querySelector("h1")!.textContent).toBe("Needs you")
})

it("goes where the Mac asked while the new app was still being chosen or loaded, once", async () => {
  const { el, online } = await open()
  await act(async () => { window.dispatchEvent(new CustomEvent("remy:navigate", { detail: { type: "navigate", view: "home", needs: true, revision: 4 } })) })
  expect(el.querySelector("header")).toBeNull()
  await online(["core.v1"])
  await vi.waitFor(() => expect(el.querySelector("h1")?.textContent).toBe("Needs you"), 5000)
  act(() => root!.unmount())
  const again = await open()
  await again.online(["core.v1"])
  await vi.waitFor(() => expect(again.el.querySelector("header")).toBeTruthy(), 5000)
  expect(again.el.querySelector("h1")!.textContent).not.toBe("Needs you")
})

it("shows the same area after the page is loaded again in one window, and Home once the window's storage is gone or under another home", async () => {
  sessionStorage.clear()
  let loaded: Awaited<ReturnType<typeof open>>
  const load = async (key: string | null) => {
    if (root) act(() => root!.unmount())
    window.remyHomeKey = key
    loaded = await open()
    await loaded.online(["core.v1"])
    await vi.waitFor(() => expect(loaded.shown()).toBe("new"), 5000)
    return loaded.el.querySelector("[data-shell=next]")!.getAttribute("data-area")
  }
  const enter = (name: string) => act(async () => { loaded.el.querySelector<HTMLButtonElement>(`nav[aria-label=Areas] button[aria-label=${name}]`)!.click(); await vi.dynamicImportSettled() })

  expect(await load("home-a")).toBe("home")
  await enter("Create")
  expect(await load("home-a")).toBe("code")
  expect(JSON.parse(sessionStorage.getItem("remy.area")!)).toEqual({ key: "home-a", area: "code" })
  await act(async () => { window.dispatchEvent(new CustomEvent("remy:navigate", { detail: { type: "navigate", view: "devices", revision: 1 } })) })
  expect(await load("home-a")).toBe("devices")

  expect(await load("home-b")).toBe("home")
  await enter("Notes")
  await loaded!.push({ type: "snapshot.clear" })
  await vi.waitFor(() => expect(loaded.el.querySelector("[data-shell=next]")!.getAttribute("data-area")).toBe("home"), 5000)
  await enter("Notes")
  expect(await load("home-c")).toBe("home")

  await enter("Create")
  expect(await load(null)).toBe("home")
  expect(sessionStorage.getItem("remy.area")).toBeNull()

  sessionStorage.setItem("remy.area", JSON.stringify({ key: "home-a", area: "gone" }))
  expect(await load("home-a")).toBe("home")

  await enter("Create")
  sessionStorage.clear()
  expect(await load("home-a")).toBe("home")
  delete window.remyHomeKey
})

it("goes where the Mac asked while loading, not to the area kept from before the reload", async () => {
  window.remyHomeKey = "home-a"
  sessionStorage.setItem("remy.area", JSON.stringify({ key: "home-a", area: "notes" }))
  const { el, online } = await open()
  await act(async () => { window.dispatchEvent(new CustomEvent("remy:navigate", { detail: { type: "navigate", view: "devices", revision: 2 } })) })
  await online(["core.v1"])
  await vi.waitFor(() => expect(el.querySelector("[data-shell=next]")?.getAttribute("data-area")).toBe("devices"), 5000)
  expect(JSON.parse(sessionStorage.getItem("remy.area")!)).toEqual({ key: "home-a", area: "devices" })
  delete window.remyHomeKey
  sessionStorage.clear()
})

it("leaves the kept area alone when an app that has closed is moved by something that outlived it", async () => {
  window.remyHomeKey = "home-a"
  let route!: Route
  const Probe = () => { route = useWindowRoute(0); return null }
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root!.render(<Probe />))
  act(() => route.go({ area: "notes" }))
  act(() => root!.unmount())
  root = undefined
  route.go({ area: "devices" })
  expect(JSON.parse(sessionStorage.getItem("remy.area")!)).toEqual({ key: "home-a", area: "notes" })
  delete window.remyHomeKey
  sessionStorage.clear()
})

it("goes where the Mac asked while the app's code was loading, before anything was drawn", async () => {
  localStorage.setItem("remy.core", "on")
  const loading = loadChosen()
  window.dispatchEvent(new CustomEvent("remy:navigate", { detail: { type: "navigate", view: "devices", revision: 3 } }))
  await loading
  const { el } = await open()
  expect(el.querySelector("[data-shell=next]")?.getAttribute("data-area")).toBe("devices")
})

it("keeps where the Mac asked to go also when the new app wasn't the last one shown", async () => {
  await loadChosen()
  window.dispatchEvent(new CustomEvent("remy:navigate", { detail: { type: "navigate", view: "devices", revision: 5 } }))
  const { el, online } = await open()
  await online(["core.v1"])
  await vi.waitFor(() => expect(el.querySelector("[data-shell=next]")?.getAttribute("data-area")).toBe("devices"), 5000)
})

it("draws the new app at once when it was the last one shown and its code was loaded first", async () => {
  localStorage.setItem("remy.core", "on")
  await loadChosen()
  const listeners = new Set<(m: Inbound) => void>(), bridge: Bridge = { send: () => {}, subscribe: (l) => { listeners.add(l); return () => { listeners.delete(l) } } }
  const el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  act(() => root!.render(<TooltipProvider><RemyProvider client={new RemyClient(bridge)}><ChosenShell bridge={bridge} native /></RemyProvider></TooltipProvider>))
  expect(el.querySelector("[data-shell=next] header")).not.toBeNull()
})

it("draws today’s app on the first render when it was preloaded", async () => {
  await loadChosen()
  const bridge: Bridge = { send: () => {}, subscribe: () => () => {} }
  const el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  act(() => root!.render(<RemyProvider client={new RemyClient(bridge)}><ChosenShell bridge={bridge} native /></RemyProvider>))
  expect(el.textContent).toBe("today")
})
