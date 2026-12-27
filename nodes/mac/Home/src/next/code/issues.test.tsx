// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { MockWork } from "@/work/mock"
import type { Issue, RunState, Thread, Work } from "@/work/model"
import { WorkProvider, WorkStore } from "@/work/store"
import { projectChoice } from "../nav"
import { Route } from "../route"
import { Issues } from "./issues"
import { Pulls } from "./pulls"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
Element.prototype.scrollIntoView ??= () => {}
let root: Root | undefined
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; projectChoice.set(""); localStorage.clear() })

const issue = (title: string, more: Partial<Issue> = {}): Issue => ({ id: title, key: "R-1", title, state: "doing", priority: 0, labels: [], assignee: "remy", project: "remy", threads: [], at: 1, ...more })
const task = (id: string, state: RunState, at = 1): Thread => ({ id, title: id, agent: "remy", at, state, project: "remy" })

async function open(change: Partial<Work>, page: "issues" | "pulls" | "todos" = "issues") {
  const source = new MockWork("live")
  let shown: Work = { ...source.read(), ...change }
  vi.spyOn(source, "read").mockImplementation(() => shown)
  const run = vi.spyOn(source, "run").mockResolvedValue({})
  const el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  const client = new RemyClient({ send: vi.fn(), subscribe: () => () => {} })
  await act(async () => root!.render(<TooltipProvider><RemyProvider client={client}><WorkProvider store={new WorkStore(source)}>{page === "pulls" ? <Pulls route={new Route({ area: "code", page })} /> : <Issues route={new Route({ area: page === "todos" ? "home" : "code", page })} container={null} todos={page === "todos"} />}</WorkProvider></RemyProvider></TooltipProvider>))
  const button = (within: Element, name: string) => [...within.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent!.trim()) === name)
  const row = (title: string) => [...el.querySelectorAll("[role=option]")].find((r) => r.textContent!.includes(title))!
  const now = (next: Partial<Work>) => act(async () => { shown = { ...shown, ...next }; source["listeners"].forEach((listener) => listener()) })
  return { el, run, button, row, now }
}

it.each([["issues", "issues", "No issues"], ["pull requests", "pulls", "No pull requests"], ["to-dos", "todos", "Nothing on your list"]] as const)("doesn't say there are no %s before it knows", async (_, page, none) => {
  const { el, now } = await open({ issues: [], threads: [], loading: true }, page)
  expect(el.textContent).not.toContain(none)
  await now({ loading: false })
  expect(el.textContent).toContain(none)
})

it("keeps an open menu, its focus and what he typed when the issue moves to another heading", async () => {
  const { button, row, now } = await open({ threads: [], issues: [issue("Other"), issue("New", { state: "todo" })] })
  const before = row("New")
  await act(async () => button(before, "With Remy")!.click())
  const field = document.querySelector<HTMLInputElement>("[cmdk-input]")!
  field.focus()
  await now({ issues: [issue("Other"), issue("New", { state: "review" })] })
  expect(row("New")).toBe(before)
  expect(document.querySelector("[cmdk-input]")).toBe(field)
  expect(document.activeElement).toBe(field)
})

it("keeps locked handoffs out of issue updates and asks for a repository on an eligible Mac", async () => {
  const subscription = { macs: [], problem: "Reconnect ChatGPT" }
  const { run, button, row, now } = await open({
    subscription, issues: [issue("Fix"), issue("Blocked item", { blocked_by: ["Fix"] })],
    projects: [{ id: "remy", name: "Remy", key: "R", branch: "main", repos: [] }],
    coders: [{ id: "mac", name: "Mac", kind: "mac", online: true }],
  })
  expect(button(row("Fix"), "Start")).toBeUndefined()
  expect(button(row("Blocked item"), "Set up ChatGPT")).toBeUndefined()
  await act(async () => button(row("Fix"), "Set up ChatGPT")!.click())
  expect(run).not.toHaveBeenCalled()
  await now({ subscription: { macs: ["mac"] } })
  await act(async () => button(row("Fix"), "Add a repository")!.click())
  expect(projectChoice.read()).toBe("remy")
  expect(run).not.toHaveBeenCalled()
})

it("keeps Start away while the press is saved, also once the issue shows under its new heading", async () => {
  const { run, button, row, now } = await open({ threads: [], issues: [issue("New", { state: "todo" })] })
  let answer = (_: object) => {}
  run.mockReturnValue(new Promise((done) => { answer = done }))
  await act(async () => button(row("New"), "Start")!.click())
  await now({ issues: [issue("New")] })
  expect(row("New").parentElement!.querySelector("h2")!.textContent).toBe("In progress")
  expect(button(row("New"), "Start")).toBeUndefined()
  await act(async () => answer({}))
  expect(button(row("New"), "Start")).toBeDefined()
})

it("offers Start on an issue in progress whose work was stopped, failed or never began", async () => {
  const { run, button, row } = await open({
    threads: [task("s", "stopped", 2), task("before", "done"), task("f", "failed"), task("d", "done"), task("r", "running")],
    issues: [issue("Stopped", { threads: ["before", "s"] }), issue("Failed", { threads: ["f"] }), issue("Never"), issue("Finished", { threads: ["d"] }), issue("Going", { threads: ["r"] }), issue("Mine", { assignee: "me" })],
  })
  expect(["Stopped", "Failed", "Never", "Finished", "Going", "Mine"].filter((title) => button(row(title), "Start"))).toEqual(["Stopped", "Failed", "Never"])
  await act(async () => button(row("Stopped"), "Start")!.click())
  expect(run.mock.calls.map(([command]) => command)).toEqual([{ type: "issue.update", issue: "Stopped", patch: { assignee: "remy", state: "doing" } }])
})

it("takes Start away while a press is on its way, and doesn't offer it when the work isn't here to look at", async () => {
  const { run, button, row } = await open({ threads: [], issues: [issue("New", { state: "todo" }), issue("Older", { threads: ["not loaded"] })] })
  expect(button(row("Older"), "Start")).toBeUndefined()
  let answer = (_: object) => {}
  run.mockReturnValue(new Promise((done) => { answer = done }))
  await act(async () => button(row("New"), "Start")!.click())
  expect(button(row("New"), "Start")).toBeUndefined()
  await act(async () => answer({}))
  expect(button(row("New"), "Start")).toBeDefined()
})

it("shows an issue's labels and date on its board card, and takes a date on any issue of his", async () => {
  const tomorrow = new Date()
  tomorrow.setDate(tomorrow.getDate() + 1)
  const { el, run, button } = await open({ issues: [issue("Paginate", { labels: ["api", "bug"], due: tomorrow.setHours(23, 59, 59, 0) }), issue("Tidy")] })
  await act(async () => button(el, "Board")!.click())
  const card = (title: string) => [...el.querySelectorAll<HTMLElement>("section [draggable]")].find((c) => c.textContent!.includes(title))!
  expect(card("Paginate").textContent).toMatch(/apibugTomorrow$/)
  await act(async () => card("Tidy").click())
  const dialog = document.querySelector("[role=dialog]")!
  await act(async () => button(dialog, "Add a date")!.click())
  await act(async () => button(dialog, "Save")!.click())
  const { patch } = run.mock.calls[0][0] as { patch: { due: number } }
  expect(new Date(patch.due).toDateString()).toBe(new Date().toDateString())
})
