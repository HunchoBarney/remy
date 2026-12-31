// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { RemyProvider } from "@/state"
import { MockWork } from "@/work/mock"
import type { Thread, Workspace } from "@/work/model"
import { useWork, WorkProvider, WorkStore } from "@/work/store"
import { WorkPane } from "./pane"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

it("keeps what it shows until newer changes are here, but not once the task works somewhere else", async () => {
  const source = new MockWork("live")
  const waiting: ((w: Workspace) => void)[] = []
  source.workspace = () => new Promise((resolve) => waiting.push(resolve))
  const store = new WorkStore(source), task = source.read().threads[0]
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  const show = (diff: Thread["diff"]) => act(async () => root.render(<WorkProvider store={store}><WorkPane thread={{ ...task, diff }} pane="changes" show={() => {}} close={() => {}} /></WorkProvider>))
  const answer = () => act(async () => waiting.at(-1)!({}))

  await show({ revision: 1, full: true, title: "Tests passed", workspace: "a" })
  await answer()
  expect(el.textContent).toContain("Tests passed")
  await show({ revision: 2, full: true, title: "Tests failed", workspace: "a" })
  expect(el.textContent).toContain("Tests passed")
  await answer()
  expect(el.textContent).toContain("Tests failed")

  await show({ revision: 3, full: true, title: "Not tested", workspace: "b" })
  expect(el.textContent).not.toContain("Tests failed")
  await answer()
  expect(el.textContent).toContain("Not tested")
  await act(async () => root.unmount())
})

it("does not keep a previous test claim when the changes become unavailable", async () => {
  const source = new MockWork("live"), store = new WorkStore(source), task = source.read().threads[0]
  const waiting: ((w: Workspace) => void)[] = []
  source.workspace = () => new Promise((resolve) => waiting.push(resolve))
  const el = document.body.appendChild(document.createElement("div")), root = createRoot(el)
  const show = (diff: Thread["diff"]) => act(async () => root.render(<WorkProvider store={store}><WorkPane thread={{ ...task, diff }} pane="changes" show={() => {}} close={() => {}} /></WorkProvider>))
  await show({ revision: 1, full: true, title: "Tests passed", workspace: "a" })
  await act(async () => waiting[0]!({}))
  expect(el.textContent).toContain("Tests passed")
  await show({ revision: 2, full: true, title: "Changes unavailable", workspace: "a", unavailable: true })
  expect(el.textContent).toContain("Changes unavailable")
  expect(el.textContent).not.toContain("Tests passed")
  await act(async () => el.querySelector<HTMLButtonElement>("[role=status] button")!.click())
  expect(waiting).toHaveLength(3)
  await act(async () => { root.unmount(); source.dispose() })
})

it("reads Terminal again when the task does something more", async () => {
  const source = new MockWork("live"), store = new WorkStore(source), task = source.read().threads[0]
  let lines = source.entries(task.id), ran = ["git status"], tell = () => {}
  source.entries = () => lines
  source.commands = async () => ran.map((output) => ({ text: "Ran " + output, output, command: true, id: { run: "r", step: output } }))
  const subscribe = source.subscribe
  source.subscribe = (listener) => { tell = listener; return subscribe(listener) }
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  await act(async () => root.render(<WorkProvider store={store}><WorkPane thread={task} pane="terminal" show={() => {}} close={() => {}} /></WorkProvider>))
  // The pane's code comes when it is first looked at.
  await vi.waitFor(async () => { await act(async () => {}); expect(el.textContent).toContain("$ git status") })
  await act(async () => { ran = [...ran, "npm test"]; lines = [...lines]; tell() })
  expect(el.textContent).toContain("$ npm test")
  await act(async () => root.unmount())
})

afterEach(() => { vi.useRealTimers(); document.body.innerHTML = "" })

/** The preview's task with a pull request that can be merged, as its pane shows it. */
async function pull(change: (source: MockWork) => void = () => {}) {
  vi.useFakeTimers()
  const source = new MockWork("live"), run = vi.spyOn(source, "run")
  change(source)
  const store = new WorkStore(source), client = new RemyClient({ send: () => {}, subscribe: () => () => {} })
  const el = document.body.appendChild(document.createElement("div")), root = createRoot(el)
  const Shown = () => <WorkPane thread={useWork().threads.find((t) => t.id === "retry")!} pane="pull" show={() => {}} close={() => {}} />
  await act(async () => root.render(<RemyProvider client={client}><WorkProvider store={store}><Shown /></WorkProvider></RemyProvider>))
  const button = (name: string) => [...el.querySelectorAll("button")].find((b) => b.textContent?.trim() === name)
  const press = (name: string) => act(async () => { button(name)!.click(); await vi.advanceTimersByTimeAsync(200) })
  const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  return { el, source, run, button, press, wait, end: () => act(async () => { root.unmount(); source.dispose() }) }
}

it("merges a pull request only after a second yes, to the commit it names", async () => {
  const h = await pull()
  const state = () => h.source.read().threads.find((t) => t.id === "retry")!.pull!.state
  await h.press("Merge…")
  expect(h.run.mock.calls.map(([command]) => command)).toEqual([{ type: "pull.merge", thread: "retry", url: "https://github.com/HunchoBarney/remy/pull/507" }])
  expect(h.button("Merge…")!.disabled).toBe(true)
  await h.wait(3000)
  expect(state()).toBe("open")
  const card = h.el.querySelector("article")!
  expect([...card.querySelectorAll("dt")].map((one) => one.textContent)).toEqual(["Pull request", "Repository", "Branch", "Commit", "Changes", "Checks", "Review", "How"])
  expect(card.textContent).toContain("4be1c0d27f9a3e58b6d1409c7a2f8e35d06b91c4")

  await h.press("Not now")
  expect(state()).toBe("open")
  expect(h.button("Merge…")!.disabled).toBe(false)

  await h.press("Merge…")
  await h.wait(3000)
  await h.press("Merge")
  expect(state()).toBe("merged")
  expect(h.el.textContent).toContain("Merged")
  expect(h.button("Merge…")).toBeUndefined()
  await h.end()
})

it("offers no merge where that isn't possible, and says why the last one didn't happen", async () => {
  const as = (merge: Thread["merge"]) => pull((source) => { const now = source.read(); source.read = () => ({ ...now, threads: now.threads.map((t) => (t.id === "retry" ? { ...t, merge } : t)) }); const kept = source.read(); source.read = () => kept })
  const off = await as(undefined)
  expect(off.button("Merge…")).toBeUndefined()
  await off.end()
  const away = await as({ state: "offline" })
  expect(away.button("Merge…")!.disabled).toBe(true)
  await away.end()
  const failed = await as({ state: "ready", why: "The check test has failed since, so nothing was merged." })
  expect(failed.el.querySelector("[role=alert]")!.textContent).toBe("The check test has failed since, so nothing was merged.")
  expect(failed.button("Merge…")!.disabled).toBe(false)
  await failed.end()
})

it("names the branch and size, and has no Checks part for a pull request without any", async () => {
  const h = await pull()
  const task = h.source.read().threads.find((t) => t.id === "retry")!
  expect(h.el.textContent).toContain(task.branch)
  expect(h.el.textContent).toContain("+" + task.added)
  expect(h.el.querySelector("[aria-label=Checks]")).not.toBeNull()
  await h.end()
  const none = await pull((source) => { source.read().threads.find((t) => t.id === "retry")!.pull!.checks = [] })
  expect(none.el.querySelector("[aria-label=Checks]")).toBeNull()
  await none.end()
})
