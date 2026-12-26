// @vitest-environment happy-dom
import { MotionConfig } from "motion/react"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Inbound, Outbound, Task } from "@/bridge/types"
import { openDetail } from "@/lib/detail"
import { openTasksOn } from "@/lib/todos"
import { RemyProvider } from "@/state"
import { Home } from "@/views/home"
import { Tasks } from "@/views/tasks"
import { DetailHost } from "./details"
import { TooltipProvider } from "./ui/tooltip"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
vi.mock("@number-flow/react", () => ({ default: ({ value }: { value: number }) => value }))

const at = (day: number, hour = 0) => new Date(2026, 11, day, hour).getTime()
const cleanup: (() => void)[] = []
afterEach(() => {
  act(() => openDetail(null))
  cleanup.splice(0).forEach((fn) => fn())
  localStorage.clear()
  vi.useRealTimers()
})

function mount(source = "todoist", writable = true, date: Partial<Task> = { due: at(23), due_all_day: true }) {
  vi.useFakeTimers({ toFake: ["Date"], now: at(23, 12) })
  const list = { id: `${source}:work`, name: "Work", source, writable }
  let task: Task = { id: `${source}:1`, list: list.id, title: "Order filters", ...date }
  const writes: Extract<Outbound, { type: "tasks.update" }>[] = []
  let receive!: (m: Inbound) => void
  const client = new RemyClient({
    send: (m) => { if (m.type === "tasks.update") writes.push(m) },
    subscribe: (fn) => { receive = fn; return () => {} },
  })
  client.start()
  const push = (m: Inbound) => act(() => receive(m))
  const read = (id?: string) => push({ type: "tasks", id, tasks: [{ ...task }], lists: [list] })
  const accept = () => {
    const change = writes.at(-1)!
    task = { ...task, due: change.task.due ?? undefined, due_all_day: change.task.due_all_day }
    read(change.id)
  }
  push({ type: "connection", state: "online" })
  read()
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  cleanup.push(() => { act(() => root.unmount()); client.dispose(); el.remove() })
  const show = (page: "home" | "tasks") => {
    act(() => openDetail(null))
    openTasksOn(client, "all")
    act(() => root.render(<TooltipProvider><MotionConfig reducedMotion="always"><RemyProvider client={client}>
      {page === "home" ? <Home go={() => {}} ask={<span />} /> : <Tasks />}
      <DetailHost key={page} container={document.body} go={() => {}} />
    </RemyProvider></MotionConfig></TooltipProvider>))
  }
  show("home")
  return { el, show, writes, push, read, accept, sourceTask: () => task }
}

const click = async (button: Element | null | undefined) => {
  expect(button).toBeTruthy()
  await act(async () => { (button as HTMLElement).click() })
  await act(async () => { await vi.dynamicImportSettled() })
}
const row = () => document.querySelector('[data-morph][aria-label^="Order filters"]')
const date = () => document.querySelector<HTMLButtonElement>('section[aria-label="Due"] button[data-slot="popover-trigger"]')
const pick = (day: number) => click(document.querySelector(`[data-day="${new Date(at(day)).toLocaleDateString("en-US")}"]`))
const remove = () => [...document.querySelectorAll("button")].find((b) => b.textContent === "Remove due date")

it("moves a task to Friday through the source, keeps it on rejection, then clears it in Home and Tasks", async () => {
  const { el, show, writes, push, read, accept, sourceTask } = mount()
  await click(row())
  await click(date())
  await pick(25)
  const { id, list } = sourceTask()
  expect(writes.map((m) => m.task)).toEqual([{ id, list, due: at(25), due_all_day: true }])
  expect(date()?.disabled).toBe(true)
  expect(date()?.textContent).toBe("Today")
  await click(date())
  expect(remove()).toBeUndefined()
  accept()
  expect(sourceTask().due).toBe(at(25))
  expect(date()?.textContent).toBe("Dec 25")
  expect(row()?.getAttribute("aria-label")).toBe("Order filters, due Fri")
  show("tasks")
  read()
  expect(el.querySelector('[aria-label="Due Fri. Change"]')).toBeTruthy()
  await click(row())
  expect(date()?.textContent).toBe("Dec 25")
  show("home")
  await click(row())
  await click(date())
  await click(remove())
  expect(writes[1].task.due).toBeNull()
  push({ type: "error", id: writes[1].id, error: "Reconnect Todoist to edit this task." })
  expect(date()?.textContent).toBe("Dec 25")
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("Reconnect Todoist")
  show("tasks")
  expect(el.textContent).toContain("Reconnect Todoist")
  expect(el.querySelector('[aria-label="Due Fri. Change"]')).toBeTruthy()
  show("home")
  await click(row())
  await click(date())
  await click(remove())
  expect(writes[2].task).toEqual({ id, list, due: null, due_all_day: false })
  accept()
  expect(sourceTask().due).toBeUndefined()
  expect(date()?.textContent).toBe("Add a due date")
  expect(el.querySelector('[aria-label$="to-dos with a due date"]')).toBeNull()
  show("tasks")
  read()
  await click(row())
  expect(date()?.textContent).toBe("Add a due date")
  expect(document.body.textContent).not.toContain("Reconnect Todoist")
  await click(date())
  await pick(24)
  expect(writes[3].task).toEqual({ id, list, due: at(24), due_all_day: true })
})

it("does not send the displayed Reminders title back when moving a date", async () => {
  const { writes } = mount("mac")
  await click(row())
  await click(date())
  await pick(25)
  expect(writes[0].task).toEqual({ id: "mac:1", list: "mac:work", due: at(25), due_all_day: true })
})

it("keeps the time when moving a timed task from the Tasks row", async () => {
  const { el, show, writes } = mount("asana", true, { due: at(23, 17) })
  show("tasks")
  await click(el.querySelector('[aria-label="Due 5:00 PM. Change"]'))
  await pick(25)
  expect(writes[0].task).toMatchObject({ due: at(25, 17), due_all_day: false })
})

it("directs a read-only task to its app even without a link", async () => {
  const { el, show, writes } = mount("linear", false)
  await click(row())
  expect(date()).toBeNull()
  expect(document.body.textContent).toContain("Change the due date in Linear.")
  show("tasks")
  expect(el.querySelector('[aria-label^="Due "]')).toBeNull()
  expect(writes).toHaveLength(0)
})

it("withdraws the picker if the source goes offline while choosing a day", async () => {
  const { push, writes } = mount()
  await click(row())
  await click(date())
  push({ type: "connection", state: "offline" })
  expect(date()).toBeNull()
  expect(remove()).toBeUndefined()
  expect(document.body.textContent).toContain("Reconnect to change the due date.")
  expect(writes).toHaveLength(0)
})

it("doesn't infer permission from a task whose list is missing", async () => {
  const { push, sourceTask, writes } = mount()
  push({ type: "tasks", tasks: [sourceTask()], lists: [] })
  await click(row())
  expect(date()).toBeNull()
  expect(document.body.textContent).toContain("Change the due date in the original app.")
  expect(writes).toHaveLength(0)
})

it("never offers to clear a Google Tasks date, including by reselecting it", async () => {
  const { writes } = mount("googletasks")
  await click(row())
  await click(date())
  expect(document.body.textContent).toContain("Clear the date in Google Tasks.")
  expect(remove()).toBeUndefined()
  await pick(23)
  expect(writes).toHaveLength(0)
  await click(date())
  await pick(25)
  expect(writes[0].task.due).toBe(at(25))
})
