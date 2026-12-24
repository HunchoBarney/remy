// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { Refused } from "@/work/core"
import { MockWork } from "@/work/mock"
import type { Command, Thread, Told, Work } from "@/work/model"
import { WorkProvider, WorkStore } from "@/work/store"
import { projectChoice } from "../nav"
import { Route } from "../route"
import { CodeOverview } from "./overview"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
let root: Root | undefined
let source: MockWork
beforeEach(() => { source = new MockWork("live") })
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; localStorage.clear(); projectChoice.set(""); source.dispose() })

const task = (id: string, more: Partial<Thread> = {}): Thread => ({ id, title: "Task " + id, agent: "patch", at: 1, state: "running", project: "remy", run: "run-" + id, ...more })

async function open(threads: Thread[], change: Partial<Work> = {}) {
  let tell = () => {}
  const subscribe = source.subscribe
  source.subscribe = (listener) => { tell = listener; return subscribe(listener) }
  const real = source.read()
  let shown: Work = { ...real, requests: [], threads, tells: true, ...change }
  vi.spyOn(source, "read").mockImplementation(() => shown)
  const now = (change: Partial<Work>) => act(async () => { shown = { ...shown, ...change }; tell() })
  const run = vi.spyOn(source, "run").mockResolvedValue({ id: "ins" })
  const client = new RemyClient({ send: vi.fn(), subscribe: () => () => {} })
  const route = new Route({ area: "code" })
  const store = new WorkStore(source)
  const el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  await act(async () => root!.render(<TooltipProvider><RemyProvider client={client}><WorkProvider store={store}><CodeOverview route={route} native={false} /></WorkProvider></RemyProvider></TooltipProvider>))
  const named = <T extends HTMLElement>(tag: string, name: string) => [...document.querySelectorAll<T>(tag)].find((b) => (b.getAttribute("aria-label") ?? b.textContent!.trim()) === name)
  const button = (name: string) => named<HTMLButtonElement>("button", name)
  const press = (name: string) => act(async () => button(name)!.click())
  const type = (text: string) => act(async () => {
    const area = named<HTMLTextAreaElement>("textarea", "Message to the picked tasks")!
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, text)
    area.dispatchEvent(new Event("input", { bubbles: true }))
  })
  const rows = (list: string) => [...(named("ul", list)?.querySelectorAll("li") ?? [])].map((li) => li.textContent)
  const sent = () => run.mock.calls.map(([command]) => command as Extract<Command, { type: "tell" }>)
  return { el, run, now, button, press, type, rows, sent, route }
}

it("sends his words to exactly the tasks he picked, in one project", async () => {
  const { press, type, rows, sent, button } = await open([task("a"), task("b"), task("c"), task("d", { project: "site" })])
  await press("Message several")
  await press("Send to Task a")
  await press("Send to Task c")
  expect(button("Send to Task d")!.disabled).toBe(true)
  expect(rows("Goes to")).toEqual(["Task a", "Task c"])
  await type("Use the new names")
  await press("Send to 2 tasks")
  expect(sent()).toEqual([{ type: "tell", project: "remy", runs: ["run-a", "run-c"], text: "Use the new names", key: expect.any(String) }])
  expect(button("Send to 2 tasks")).toBeUndefined()
})

it("offers no task that couldn't take it, and says why", async () => {
  const { press, button, el } = await open([task("a"), task("b"), task("asks", { state: "needs_you" }), task("stops", { stopping: true }), task("waits", { state: "queued", run: undefined }), task("ended", { parent: "a", state: "done", run: undefined })])
  await press("Message several")
  expect(button("Send to Task asks")!.disabled).toBe(true)
  expect(button("Send to Task stops")!.disabled).toBe(true)
  expect(button("Send to Task waits")!.disabled).toBe(true)
  expect(el.textContent).toContain("Hasn’t started yet")
  expect(button("Send to Task ended")).toBeUndefined()
  expect(el.textContent).toContain("Waiting for your answer")
  expect(button("Stop: Task a")).toBeUndefined()
})

it("shows before he sends which tasks changed, and leaves those out", async () => {
  const { press, type, rows, sent, now, run, button } = await open([task("a"), task("b"), task("c"), task("d")])
  await press("Message several")
  for (const id of ["a", "b", "c", "d"]) await press("Send to Task " + id)
  await type("Use the new names")
  await now({ threads: [task("a"), task("b", { state: "done", run: undefined }), task("c", { run: "run-later" }), task("d", { state: "needs_you" })] })
  expect(rows("Goes to")).toEqual(["Task a", "Task bDone · won’t get it", "Task cOn to other work now · won’t get it", "Task dWaiting for your answer · won’t get it"])
  let answer = (_: Error) => {}
  run.mockImplementationOnce(() => new Promise((_, fail) => { answer = fail }))
  await press("Send to 1 task")
  expect(sent()[0].runs).toEqual(["run-a"])
  await now({ threads: [task("a", { state: "done", run: undefined }), task("b", { state: "done", run: undefined }), task("c", { run: "run-later" }), task("d")] })
  const went = ["Task a", "Task bLeft out · won’t get it", "Task cLeft out · won’t get it", "Task dLeft out · won’t get it"]
  expect(rows("Goes to")).toEqual(went)
  await act(async () => answer(new Error("Remy didn’t answer.")))
  expect(rows("Goes to")).toEqual(went)
  await now({ tells: false })
  expect(button("Send again")!.disabled).toBe(true)
  await now({ tells: true })
  await press("Send again")
  expect(sent()[1]).toEqual(sent()[0])
})

it("sends a press the brain didn't answer again as the same press, and a refused one as a new one", async () => {
  const { press, type, sent, run, now, el } = await open([task("a"), task("b")])
  await press("Message several")
  await press("Send to Task a")
  await press("Send to Task b")
  await type("Use the new names")
  run.mockRejectedValueOnce(new Error("Remy didn’t answer."))
  await press("Send to 2 tasks")
  expect(el.textContent).toContain("Send again won’t reach a task twice.")
  await now({ threads: [task("a"), task("b", { state: "done", run: undefined })] })
  run.mockRejectedValueOnce(new Refused("No.", "invalid"))
  await press("Send again")
  expect(sent()[1]).toEqual(sent()[0])
  await press("Send to 1 task")
  expect(sent()[2].key).not.toBe(sent()[0].key)
})

it("shows who has it, who is still to get it and who missed it and why", async () => {
  const told: Told = { id: "ins", at: 1, text: "Use the new names", targets: [
    { run: "run-a", thread: "a", title: "Task a", state: "taken" },
    { run: "run-b", thread: "b", title: "Task b", state: "waiting" },
    { run: "run-c", thread: "c", title: "Task c", state: "missed", reason: "It had already finished." },
    { run: "run-d", thread: "d", title: "Task d", state: "waiting" },
    { run: "run-e", thread: "e", title: "Task e", state: "unconfirmed", reason: "Studio PC was removed." },
  ] }
  const { press, type, rows, now, el, button } = await open([task("a"), task("b", { runner_id: "pc" }), task("c"), task("d"), task("e")], { coders: [{ id: "pc", name: "Studio PC", kind: "pc", online: false }] })
  await press("Message several")
  for (const id of ["a", "b", "c", "d", "e"]) await press("Send to Task " + id)
  await type("Use the new names")
  await press("Send to 5 tasks")
  await now({ told: [told], threads: [task("a"), task("b", { runner_id: "pc" }), task("c"), task("d", { stopping: true, run: undefined, runner_id: "pc" }), task("e")] })
  expect(el.textContent).toContain("1 of 5 got it")
  expect(rows("Who got it")).toEqual(["Task aGot it", "Task bGoes when Studio PC is back online", "Task cDidn’t get it. It had already finished.", "Task dNot confirmed yet", "Task eCan’t tell if it got this. Studio PC was removed."])
  await press("Close")
  expect(rows("Who got it")).toEqual([])
  expect(button("Message several")).toBeDefined()
})

it("isn't offered by a brain that can't, or with one task to pick", async () => {
  const { button, now } = await open([task("a"), task("b")], { tells: false })
  expect(button("Message several")).toBeUndefined()
  await now({ tells: true })
  expect(button("Message several")).toBeDefined()
  await now({ threads: [task("a"), task("b", { state: "needs_you" })] })
  expect(button("Message several")).toBeUndefined()
})
