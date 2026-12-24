// @vitest-environment happy-dom
import { act, type ReactNode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, expect, it } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Inbound } from "@/bridge/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { share } from "@/lib/share"
import { RemyProvider } from "@/state"
import { MockWork } from "@/work/mock"
import type { Did, Thread, Work } from "@/work/model"
import { WorkProvider, WorkStore } from "@/work/store"
import { GoalSide } from "./code/goal/side"
import { DidView } from "./did"
import { HomeArea, HomeSide } from "./home"
import { Rail } from "./rail"
import { Route } from "./route"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let root: Root | undefined
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; localStorage.clear() })

const task = (id: string, more: Partial<Thread> = {}): Thread => ({ id, title: `Task ${id}`, agent: "patch", at: 1, state: "running", ...more })

/** Work that arrives the way the brain's does: made anew each time, and kept as the same objects wherever it says the same. */
function mount(node: (route: Route) => ReactNode, first: Partial<Work>) {
  const source = new MockWork("live")
  const listeners = new Set<() => void>()
  let work: Work = { ...source.read(), requests: [], did: [], plans: [], ...first }
  source.read = () => work
  source.subscribe = (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } }
  let receive: (message: Inbound) => void = () => {}
  const client = new RemyClient({ send: () => {}, subscribe: (l) => { receive = l; return () => {} } })
  client.start()
  const el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  act(() => root!.render(<TooltipProvider><RemyProvider client={client}><WorkProvider store={new WorkStore(source)}>{node(new Route())}</WorkProvider></RemyProvider></TooltipProvider>))
  act(() => { for (const message of [{ type: "connection", state: "online" }, { type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected" }] }, { type: "feed", items: [] }]) receive(message as unknown as Inbound) })
  const set = (more: Partial<Work>) => act(() => { work = share(work, { ...structuredClone(work), ...more }); listeners.forEach((tell) => tell()) })
  return { el, client, set, read: () => work }
}

it.each<[string, Partial<Thread>, Partial<Thread>, string, string]>([
  ["starts", { state: "queued" }, { state: "running" }, "Queued", "Working"],
  ["waits for his yes", { state: "queued" }, { state: "needs_you" }, "Queued", "Needs you"],
  ["loses its computer", { step: "Reading" }, { step: "MacBook is offline", lost: true }, "Reading", "MacBook is offline"],
  ["fails", { step: "Reading" }, { step: undefined, state: "failed" }, "Reading", "Failed"],
])("says so on the row of a chat that %s, and leaves the row beside it alone", (_, was, now, before, after) => {
  const { el, set, read } = mount((route) => <HomeSide route={route} />, { threads: [task("a", was), task("b")] })
  const row = (id: string) => el.querySelector(`button[title="Task ${id}"]`)!
  expect(row("a").textContent).toContain(before)
  const beside = read().threads[1]
  set({ threads: [task("a", now), task("b")] })
  expect(row("a").textContent).toContain(after)
  expect(row("a").textContent).not.toContain(before)
  expect(read().threads[1]).toBe(beside)
})

it("follows a helper's state wherever the task it helps shows as working", () => {
  const home = mount((route) => <><Rail route={route} unread={{}} /><HomeArea route={route} container={null} /></>, { threads: [task("a"), task("b", { parent: "a" })] })
  const parent = home.read().threads[0]
  const working = () => [home.el.querySelectorAll('nav [aria-label="Working"]').length, home.el.querySelectorAll(".face-work").length]
  expect(working()).toEqual([2, 2])
  home.set({ threads: [task("a"), task("b", { parent: "a", state: "needs_you" })] })
  expect(working()).toEqual([0, 0])
  home.set({ threads: [task("a"), task("b", { parent: "a" })] })
  expect(working()).toEqual([2, 2])
  home.set({ threads: [task("a"), task("b", { parent: "a", lost: true })] })
  expect(working()[0]).toBe(0)
  expect(home.read().threads[0]).toBe(parent)
})

it("calls a renamed task by its new name on every row, and changes nothing else", () => {
  const project = new MockWork("live").read().projects[0].id
  const done = (id: string, more: Partial<Did> = {}): Did => ({ id, at: Date.now(), agent: "remy", text: "Didn't finish what you asked", state: "failed", ...more })
  const { el, set, read } = mount((route) => <><HomeSide route={route} /><GoalSide route={route} native={false} /><DidView route={route} /></>, {
    threads: [task("a"), task("b", { project })], did: [done("1", { thread: "a", task: "Task a" }), done("2", { thread: "b", task: "Task b" })],
  })
  const times = (words: string) => el.textContent!.split(words).length - 1
  expect([times("Task a"), times("Task b")]).toEqual([2, 2])
  const { threads: [, other], did: [, beside] } = read()
  set({ threads: [task("a", { title: "Lisbon in May" }), task("b", { project })], did: [done("1", { ...read().did[0], task: "Lisbon in May" }), read().did[1]] })
  expect([times("Task a"), times("Lisbon in May"), times("Task b")]).toEqual([0, 2, 2])
  expect(read().threads[1]).toBe(other)
  expect(read().did[1]).toBe(beside)
  set({ threads: [read().threads[0], task("b", { project, title: "Fix the sidebar" })] })
  expect(el.querySelector('[aria-label="Create"]')!.textContent).toContain("Fix the sidebar")
})

it("calls someone by a new name on a row that is itself unchanged", () => {
  const { el, client, read } = mount((route) => <DidView route={route} />, { did: [{ id: "1", at: Date.now(), agent: "remy", text: "Sent an email to dana@example.com", state: "done" }] })
  const line = () => el.querySelector(".line-clamp-2")!.textContent
  const row = read().did[0]
  const name = (name: string) => act(() => client.contacts.keep([{ id: "dana", name, emails: [{ value: "dana@example.com" }], phones: [] }]))
  name("Dana Wu")
  expect(line()).toBe("Sent an email to Dana Wu")
  name("Dana Reyes")
  expect(line()).toBe("Sent an email to Dana Reyes")
  expect(read().did[0]).toBe(row)
})
