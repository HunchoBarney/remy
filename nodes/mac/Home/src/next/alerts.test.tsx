// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { toast } from "sonner"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { MockWork } from "@/work/mock"
import { emptyWork, type Plan, type Request, type Thread, type Work } from "@/work/model"
import { useWork, WorkProvider, WorkStore, type WorkSource } from "@/work/store"
import { Alerts } from "./alerts"
import { useRequestRows } from "./request-row"
import { useBeside } from "./talk"
import { Route, type Place } from "./route"

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
delete (Element.prototype as Partial<Element>).animate
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }))
vi.mock("@/components/mail/open-link", () => ({ openInGmail: vi.fn() }))

let root: Root
afterEach(() => { act(() => root.unmount()); vi.restoreAllMocks(); window.dispatchEvent(new Event("focus")); vi.mocked(toast).mockClear() })

const seed = new MockWork("live").read()
const chat = { ...seed.threads[0], id: "t1", agent: "remy", project: undefined, parent: undefined, about: undefined, state: "running" as const, title: "Fix it" }
const Panel = ({ thread }: { thread?: string }) => { useBeside(thread, undefined, () => {}); return null }
/** Shows each of these in turn while he is in Mail or at `place`, with Ask Remy's panel open on `beside`. */
async function told(steps: Partial<Work>[], beside?: string, place: Place = { area: "mail" }, first: Partial<Work> = { threads: [chat] }) {
  let now: Work = { ...seed, requests: [], ...first }
  const listeners = new Set<() => void>()
  const source = { read: () => now, subscribe: (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } } } as unknown as WorkSource
  const route = new Route()
  route.go(place)
  root = createRoot(document.createElement("div"))
  await act(async () => root.render(<WorkProvider store={new WorkStore(source)}><Alerts route={route} />{beside && <Panel thread={beside} />}</WorkProvider>))
  for (const step of steps) await act(async () => { now = { ...now, ...step }; listeners.forEach((l) => l()) })
  return vi.mocked(toast).mock.calls.map(([title]) => title)
}

it("says nothing of the chat he is reading in Ask Remy's panel, and still tells of another", async () => {
  expect(await told([{ threads: [{ ...chat, state: "done" }] }], "t1")).toEqual([])
  act(() => root.unmount())
  expect(await told([{ threads: [{ ...chat, state: "done" }] }], "t2")).toEqual(["Remy finished"])
})

it.each(["open", "closed", "away", "background"])("alerts only for unseen requests when a Today reply asks again (%s)", async (state) => {
  const mail = seed.requests.find((r) => r.id === "r-mike")!
  let now: Work = { ...seed, requests: [mail] }
  const listeners = new Set<() => void>()
  const source = { read: () => now, subscribe: (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } } } as unknown as WorkSource
  const push = (change: Partial<Work>) => act(async () => { now = { ...now, ...change }; listeners.forEach((l) => l()) })
  const route = new Route()
  const client = new RemyClient({ send: () => {}, subscribe: () => () => {} })
  const Cards = () => useRequestRows(useWork().requests, route)
  const el = document.createElement("div")
  root = createRoot(el)
  await act(async () => root.render(<TooltipProvider><RemyProvider client={client}><WorkProvider store={new WorkStore(source)}><Alerts route={route} /><Cards /></WorkProvider></RemyProvider></TooltipProvider>))
  await act(async () => el.querySelector<HTMLElement>("[data-press-row]")!.click())
  await push({ requests: [], closed: [{ ...mail, unsent: true, closed: "New reply" }] })
  const card = () => document.querySelector("[role=dialog][data-state=open]")
  expect(card()?.textContent).toContain("New reply")
  if (state === "closed") await act(async () => card()!.querySelector<HTMLElement>("[aria-label=Close]")!.click())
  if (state === "away") route.go({ area: "mail" })
  if (state === "background") {
    vi.spyOn(document, "hasFocus").mockReturnValue(false)
    window.dispatchEvent(new Event("blur"))
  }
  const again = { ...mail, id: "again", at: mail.at + 1, title: "Revised reply" }
  await push({ requests: [again, { ...asks(mail.thread), title: "Another decision" }] })
  if (state === "open") expect(card()?.textContent).toContain(again.title)
  expect(vi.mocked(toast).mock.calls.map(([, options]) => options?.description)).toEqual(state === "open" ? ["Another decision"] : ["Revised reply", "Another decision"])
})

const task = (id: string, more: Partial<Thread> = {}): Thread => ({ id, title: "Task " + id, agent: "remy", at: 1, state: "running", project: "remy", ...more })
const team = [task("a"), task("b"), task("a-helper", { parent: "a" })]
const plans: Plan[] = [{ id: "pln", at: 1, title: "Launch it", goal: "Launch it", project: "remy", state: "started", pieces: team.slice(0, 2).map((t) => ({ id: t.id, title: t.title, text: t.title, agent: t.agent, runner: "brain", after: [], state: "going", thread: t.id })) }]
const asks = (thread?: string): Request => ({ id: "ask", agent: "remy", kind: "command", title: "Publish it", yes: "Publish", at: 1, thread })
const goal: Place = { area: "code", page: "goal", id: "pln" }, agent: Place = { area: "code", page: "chat", id: "a" }, changes: Place = { ...agent, page: "changes" }, needs: Place = { area: "home", page: "needs" }
const tell = (place: Place, more: Partial<Work>) => told([more], undefined, place, { threads: [...team, task("other")], plans })
const ends = (id: string): Partial<Work> => ({ threads: [...team, task("other")].map((t) => (t.id === id ? { ...t, state: "done" } : t)) })

it.each<[string, Place, Partial<Work>, string[]]>([
  ["what a goal's team asks on its page", goal, { requests: [asks("b")] }, []],
  ["what a helper asks on its goal's page", goal, { requests: [asks("a-helper")] }, []],
  ["one of a goal's team that finished on its page", goal, ends("a"), []],
  ["another goal's question", goal, { requests: [asks("other")] }, ["Remy needs you"]],
  ["another goal that finished", goal, ends("other"), ["Remy finished"]],
  ["what the open agent asks", agent, { requests: [asks("a")] }, []],
  ["what its helper asks", agent, { requests: [asks("a-helper")] }, []],
  ["the open agent finishing beside its changes", changes, ends("a"), []],
  ["what another of its team asks", agent, { requests: [asks("b")] }, ["Remy needs you"]],
  ["another of its team finishing", agent, ends("b"), ["Remy finished"]],
  ["a request in Needs you", needs, { requests: [asks("a")] }, []],
  ["a task finishing while Needs you is open", needs, ends("a"), ["Remy finished"]],
])("tells only of what isn't in front of him: %s", async (_, place, more, titles) => {
  expect(await tell(place, more)).toEqual(titles)
})

it("tells of what he has open while the window is in the background", async () => {
  vi.spyOn(document, "hasFocus").mockReturnValue(false)
  window.dispatchEvent(new Event("blur"))
  expect(await tell(goal, { requests: [asks("b")] })).toEqual(["Remy needs you"])
  act(() => root.unmount())
  vi.mocked(toast).mockClear()
  expect(await told([{ threads: [{ ...chat, state: "done" }] }], "t1")).toEqual(["Remy finished"])
})

it("says nothing finished once he says no to a merge, and says so once it is merged", async () => {
  const merging = { ...chat, merge: { state: "asking" as const } }
  expect(await told([{ threads: [merging] }, { threads: [{ ...merging, state: "done", merge: { state: "ready" } }] }])).toEqual([])
  act(() => root.unmount())
  expect(await told([{ threads: [merging] }, { threads: [{ ...merging, state: "done", merge: undefined }] }])).toEqual(["Remy finished"])
})

it.each(["loading", "loaded"])("says once that a conversation finished, when the app opened while it was %s", async (start) => {
  const seed = new MockWork("live").read()
  const thread = { ...seed.threads[0], id: "t1", parent: undefined, about: undefined, state: "running" as const, title: "Fix it" }
  const before: Work = { ...seed, threads: [thread], requests: [] }
  let now = start === "loading" ? emptyWork : before
  const listeners = new Set<() => void>()
  const source = { read: () => now, subscribe: (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } } } as unknown as WorkSource
  const push = (work: Work) => act(async () => { now = work; listeners.forEach((l) => l()) })
  const route = new Route()
  route.go({ area: "settings" })
  root = createRoot(document.createElement("div"))
  await act(async () => root.render(<WorkProvider store={new WorkStore(source)}><Alerts route={route} /></WorkProvider>))
  await push(before)
  expect(toast).not.toHaveBeenCalled()
  await push({ ...before, threads: [{ ...thread, state: "done" }] })
  await push({ ...now })
  expect(vi.mocked(toast).mock.calls).toEqual([[expect.stringMatching(/ finished$/), expect.objectContaining({ description: "Fix it" })]])
})
