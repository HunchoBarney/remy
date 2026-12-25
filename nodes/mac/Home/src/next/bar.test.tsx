// @vitest-environment happy-dom
import { act, type ReactNode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, expect, it } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Inbound } from "@/bridge/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { MockWork } from "@/work/mock"
import type { Thread } from "@/work/model"
import { WorkProvider, WorkStore } from "@/work/store"
import { Bar } from "./bar"
import { Bots } from "./bots"
import { HomeArea } from "./home"
import { Rail } from "./rail"
import { Route } from "./route"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let root: Root | undefined
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; localStorage.clear() })

const thread = (id: string, state: Thread["state"], more: Partial<Thread> = {}): Thread => ({ id, title: `Task ${id}`, agent: "patch", at: 1, state, ...more })
function show(threads: Thread[], node: ReactNode) {
  const source = new MockWork("live")
  const work = { ...source.read(), threads, requests: [] }
  source.read = () => work
  let receive: (message: Inbound) => void = () => {}
  const client = new RemyClient({ send: () => {}, subscribe: (l) => { receive = l; return () => {} } })
  client.start()
  const el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  act(() => root!.render(<TooltipProvider><RemyProvider client={client}><WorkProvider store={new WorkStore(source)}>{node}</WorkProvider></RemyProvider></TooltipProvider>))
  act(() => { for (const message of [{ type: "connection", state: "online" }, { type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected" }] }, { type: "feed", items: [] }]) receive(message as unknown as Inbound) })
  return el
}
const mount = (threads: Thread[]) => {
  const el = show(threads, <Bar route={new Route()} search={() => {}} stop={() => {}} dock={false} setDock={() => {}} />)
  return [...el.querySelectorAll("button")].map((b) => b.getAttribute("aria-label")).filter((label) => /working|queued/.test(label ?? ""))
}

it("counts as working only what is working", () => {
  expect(mount([thread("a", "running"), thread("b", "queued"), thread("c", "needs_you")])).toEqual(["1 working"])
})
it("says what only waits its turn is queued", () => {
  expect(mount([thread("b", "queued"), thread("c", "needs_you")])).toEqual(["1 queued"])
})
it("leaves what only waits for him to what there is to answer", () => {
  expect(mount([thread("c", "needs_you")])).toEqual([])
})
it("doesn't count one whose computer is offline, or whose helpers all wait for him", () => {
  expect(mount([thread("a", "running", { lost: true })])).toEqual([])
  act(() => root!.unmount())
  expect(mount([thread("a", "running"), thread("b", "needs_you", { parent: "a" })])).toEqual([])
  act(() => root!.unmount())
  expect(mount([thread("a", "running"), thread("b", "needs_you", { parent: "a" }), thread("c", "running", { parent: "a" })])).toEqual(["2 working"])
  act(() => root!.unmount())
  expect(mount([thread("a", "running"), thread("b", "running", { parent: "a", lost: true })])).toEqual([])
  act(() => root!.unmount())
  expect(mount([thread("a", "running"), thread("b", "running", { parent: "a" }), thread("c", "needs_you", { parent: "b" })])).toEqual([])
  act(() => root!.unmount())
  expect(mount([thread("a", "running"), thread("b", "needs_you", { parent: "a", detached: true })])).toEqual(["1 working"])
})
it("puts a working dot on an area only while something works there", () => {
  const dots = (state: Thread["state"]) => {
    const el = show([thread("a", state)], <Rail route={new Route()} unread={{}} />)
    const on = [...el.querySelectorAll('[aria-label="Working"]')].map((dot) => dot.closest("button")!.getAttribute("aria-label"))
    act(() => root!.unmount())
    return on
  }
  expect(dots("needs_you")).toEqual([])
  expect(dots("queued")).toEqual([])
  expect(dots("running")).toEqual(["Home", "Bots"])
})
it("lists on Home what is at work, and says of one on an offline computer only that", () => {
  const el = show([thread("a", "running", { started_at: 1 }), thread("b", "running", { lost: true, step: "MacBook is offline", started_at: 1 }), thread("c", "running"), thread("d", "needs_you", { parent: "c" })], <HomeArea route={new Route()} container={null} />)
  const rows = [...el.querySelectorAll('[aria-label="Working on"] [role=button]')].filter((row) => /^Task/.test(row.querySelector(".text-body")?.textContent ?? ""))
  expect(rows.map((row) => row.querySelector(".text-body")!.textContent)).toEqual(["Task a", "Task b"])
  expect(rows.map((row) => Boolean(row.querySelector(".face-work")))).toEqual([true, false])
  expect(rows[1].textContent).toMatch(/MacBook is offline$/)
})
it("moves a bot's face only while it is at work", () => {
  const moves = (id: string | undefined, more: Partial<Thread>) => {
    const route = new Route()
    act(() => route.go({ area: "bots", id }))
    const el = show([thread("a", "running", more)], <Bots route={route} container={null} />)
    expect(el.textContent).toContain("Task a")
    const on = el.querySelectorAll(".face-work").length
    act(() => root!.unmount())
    return on
  }
  for (const id of [undefined, "patch"]) {
    expect(moves(id, {})).toBe(1)
    expect(moves(id, { lost: true, step: "MacBook is offline" })).toBe(0)
  }
})

it("says in the bar that the link is lost, when Remy tries again, and lets him try now", () => {
  let receive: (message: Inbound) => void = () => {}
  const sent: string[] = [], push = (message: object) => act(() => receive(message as Inbound))
  const client = new RemyClient({ send: (m) => { sent.push(m.type) }, subscribe: (l) => { receive = l; return () => {} } })
  client.start()
  root = createRoot(document.body.appendChild(document.createElement("div")))
  act(() => root!.render(<TooltipProvider><RemyProvider client={client}><WorkProvider store={new WorkStore(new MockWork("live"))}><Bar route={new Route()} search={() => {}} stop={() => {}} dock={false} setDock={() => {}} /></WorkProvider></RemyProvider></TooltipProvider>))
  const button = (name: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === name)
  push({ type: "agenda", items: [] })
  push({ type: "connection", state: "online" })
  expect(button("Offline")).toBeUndefined()
  const status = document.querySelector("[role=status]")
  push({ type: "connection", state: "offline", retry_at: Date.now() + 9_500 })
  expect(document.querySelector("[role=status]")).toBe(status)
  expect(status?.textContent).toBe("Can't reach Remy's servers")
  act(() => button("Offline")!.click())
  expect(document.body.textContent).toMatch(/Retrying in (9|10) s/)
  act(() => button("Try again")!.click())
  expect(sent).toContain("reconnect")
  push({ type: "connection", state: "online" })
  expect(button("Offline")).toBeUndefined()
})
