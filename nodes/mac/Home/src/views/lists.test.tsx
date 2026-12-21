// @vitest-environment happy-dom
import { act, useState } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { MotionGlobalConfig } from "motion/react"
import { RemyClient } from "@/bridge/client"
import type { FeedItem, Inbound, Outbound } from "@/bridge/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { Home } from "./home"
import { Inbox } from "./inbox"
import { Tasks } from "./tasks"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
vi.mock("@number-flow/react", () => ({ default: ({ value }: { value: number }) => value }))
MotionGlobalConfig.skipAnimations = true

const waiting: FeedItem = { id: "w", kind: "waiting", title: "Estimate", app: "gmail", at: Date.now() }
const review: FeedItem = { ...waiting, id: "r", kind: "review", title: "Design review" }
const confirm = { type: "confirm", id: "c", prompt: "Send the estimate?", kind: "send", expires_at: Date.now() + 300_000 } as const
const lists = [{ id: "l", name: "My tasks", source: "remy", writable: true }]
const tasks = Array.from({ length: 15 }, (_, i) => ({ id: String(i), title: `Follow up ${i}`, list: "l", done: i === 14 }))
let cleanup: () => void
afterEach(() => cleanup())

function mount(initial: "home" | "tasks" | "inbox") {
  const sent: Outbound[] = []
  let receive: (m: Inbound) => void = () => {}
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (l) => { receive = l; return () => {} } })
  client.start()
  const push = (m: Inbound) => act(() => receive(m))
  push({ type: "connection", state: "online" })
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  cleanup = () => { act(() => root.unmount()); el.remove(); client.dispose() }
  function Views() {
    const [view, setView] = useState(initial)
    if (view === "home") return <Home go={(v) => { if (v === "tasks") setView(v) }} />
    return view === "tasks" ? <Tasks /> : <Inbox onChat={() => {}} />
  }
  act(() => root.render(<TooltipProvider><RemyProvider client={client}><Views /></RemyProvider></TooltipProvider>))
  const button = (label: string) => [...el.querySelectorAll("button")].find((b) => b.textContent?.startsWith(label))
  const click = (label: string) => act(() => button(label)!.click())
  const taskInput = () => el.querySelector<HTMLInputElement>('input[aria-label="New task"]')!
  const type = (text: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(taskInput(), text)
    taskInput().dispatchEvent(new Event("input", { bubbles: true }))
  })
  return { el, sent, push, button, click, receive, taskInput, type }
}

it("keeps approvals ahead of routine work on Home while someone else's reply is pending", () => {
  const { el, push, button } = mount("home")
  push({ type: "feed", items: [waiting, review] })
  for (const id of ["1", "2", "3"]) push({ type: "run", id, state: "running", app: "Files", device: "Mac", title: `Export ${id}` })
  push(confirm)
  expect(button("Not now")).toBeDefined()
  const text = el.textContent!
  expect(text).toContain("Export 1")
  expect(text).toContain(waiting.title)
  expect(text.indexOf(confirm.prompt)).toBeLessThan(text.indexOf("Working on"))
})

it("keeps approvals visible in Inbox even while waiting on someone else", () => {
  const { el, push, click, button } = mount("inbox")
  push({ type: "feed", items: [waiting, review] })
  for (const id of ["1", "2", "3"]) push({ type: "run", id, state: "running", app: "Files", device: "Mac", title: `Export ${id}` })
  push(confirm)
  click("Waiting on")
  expect(button("Not now")).toBeDefined()
  expect(el.textContent).toContain(confirm.prompt)
  push({ type: "feed", items: [review] })
  expect(button("Waiting on")).toBeUndefined()
  expect(button("Not now")).toBeDefined()
  expect(el.textContent).toContain(review.title)
  push({ type: "feed", items: [review, waiting] })
  expect(button("For you")?.getAttribute("data-state")).toBe("on")
})

it("puts decisions first even without a filter", () => {
  const { el, push } = mount("home")
  push({ type: "run", id: "1", state: "running", app: "Files", device: "Mac", title: "Export logs" })
  push(confirm)
  expect(el.textContent).toContain(confirm.prompt)
  expect(el.textContent!.indexOf(confirm.prompt)).toBeLessThan(el.textContent!.indexOf("Working on"))
})

it("does not silently restore a discarded Waiting on selection", () => {
  const { push, click, button } = mount("inbox")
  push({ type: "feed", items: [waiting, review] })
  click("Waiting on")
  expect(button("Waiting on")?.getAttribute("data-state")).toBe("on")
  push({ type: "feed", items: [review] })
  push({ type: "feed", items: [review, waiting] })
  expect(button("For you")?.getAttribute("data-state")).toBe("on")
})

it.each(["home", "tasks"] as const)("links from %s to the 14 undated tasks without counting finished work", (view) => {
  const { el, push, button, click } = mount(view)
  push({ type: "tasks", lists, tasks })
  expect(button("No date")?.textContent ?? "").toContain("14")
  click("No date")
  expect(button("No date")?.getAttribute("data-state")).toBe("on")
  expect(el.textContent).toContain("Follow up 13")
  expect(el.textContent).not.toContain("Nothing due today")
})

it("does not carry or submit another Home's task draft when list IDs repeat", () => {
  const { push, receive, button, sent, type, taskInput } = mount("tasks")
  push({ type: "tasks", lists, tasks: [] })
  type("Private task")
  const add = button("Add")!
  expect(add.disabled).toBe(false)
  act(() => {
    receive({ type: "snapshot.clear" })
    receive({ type: "tasks", lists, tasks: [] })
    add.click()
  })
  expect(sent.filter((m) => m.type === "tasks.create")).toHaveLength(0)
  expect(taskInput().value).toBe("")
})

it("requires a title after interpreting a date", () => {
  const { el, push, button, sent, type } = mount("tasks")
  push({ type: "tasks", lists, tasks: [] })
  type("Tomorrow")
  expect(button("Add")?.disabled).toBe(true)
  expect(el.textContent).toContain("Task title required")
  type("Pay rent tomorrow")
  expect(button("Add")?.disabled).toBe(false)
  act(() => button("Add")!.click())
  expect(sent.filter((m) => m.type === "tasks.create")).toMatchObject([{ task: { title: "Pay rent", due: expect.any(Number) } }])
})

it("ignores a late task creation error from another Home", () => {
  const { el, push, click, sent, type } = mount("tasks")
  push({ type: "tasks", lists, tasks: [] })
  type("Previous task")
  click("Add")
  const add = sent.find((m) => m.type === "tasks.create")!
  push({ type: "snapshot.clear" })
  push({ type: "tasks", lists, tasks: [] })
  push({ type: "error", id: add.id, error: "Private previous task error" })
  expect(el.textContent).not.toContain("Private previous task error")
})

it("unlocks a task add that was pending when the Home changed", () => {
  const { push, click, button, sent, type, taskInput } = mount("tasks")
  push({ type: "tasks", lists, tasks: [] })
  type("Previous task")
  click("Add")
  expect(button("Adding")).toBeDefined()
  push({ type: "snapshot.clear" })
  push({ type: "tasks", lists, tasks: [] })
  expect(taskInput().readOnly).toBe(false)
  type("Current task")
  expect(button("Add")?.disabled).toBe(false)
  click("Add")
  expect(sent.filter((m) => m.type === "tasks.create").map((m) => m.task.title)).toEqual(["Previous task", "Current task"])
})

it("keeps a remote read failure visible after an empty local response, then retries", () => {
  const { el, sent, push } = mount("tasks")
  const reads = () => sent.filter((m) => m.type === "tasks.get")
  const id = reads().at(-1)!.id
  push({ type: "error", id, error: "Unable to load tasks" })
  expect(el.textContent).toContain("Unable to load tasks")
  push({ type: "tasks", part: "mac", id, lists: [], tasks: [] })
  expect(el.textContent).not.toContain("Nothing due today")
  const retry = el.querySelector<HTMLButtonElement>('[role="alert"] button')!
  act(() => { retry.click(); retry.click() })
  expect(reads()).toHaveLength(2)
  expect(el.textContent).not.toContain("Nothing due today")
  push({ type: "tasks", part: "brain", id: reads().at(-1)!.id, lists, tasks })
  expect(el.textContent).toContain("No date")
})

it("doesn't claim the whole task list is empty when only the undated filter is empty", () => {
  const { el, push, click } = mount("tasks")
  push({ type: "tasks", lists, tasks: [{ ...tasks[0], due: Date.now() }] })
  click("No date")
  expect(el.textContent).toContain("No undated tasks")
})
