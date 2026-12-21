// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { MotionConfig } from "motion/react"
import { expect, it, vi } from "vitest"
import { RemyClient } from "./bridge/client"
import type { Inbound, Outbound } from "./bridge/types"
import { DetailHost } from "./components/details"
import { TooltipProvider } from "./components/ui/tooltip"
import { openDetail } from "./lib/detail"
import { RemyProvider } from "./state"
import { Tasks } from "./views/tasks"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate

it("keeps a thread open on reconnect but never opens or fetches a matching mention in the next Home", () => {
  const sent: Outbound[] = []
  let receive!: (m: Inbound) => void
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (f) => { receive = f; return () => {} } })
  client.start()
  const push = (m: Inbound) => act(() => receive(m))
  const reads = () => sent.filter((m) => m.type === "feed.detail")
  const row = { id: "slack:channel:123", app: "slack", kind: "mention", at: 1, title: "First mention", from: { name: "Jo" } } as const
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  try {
    act(() => root.render(
      <TooltipProvider><MotionConfig reducedMotion="always"><RemyProvider client={client}>
        <DetailHost container={document.body} go={() => {}} />
      </RemyProvider></MotionConfig></TooltipProvider>
    ))
    push({ type: "connection", state: "online" })
    push({ type: "features", types: ["feed.detail"] })
    push({ type: "feed", items: [row] })
    act(() => openDetail({ kind: "feed", id: row.id }))
    push({ type: "connection", state: "offline" })
    push({ type: "connection", state: "online" })
    expect(document.body.textContent).toContain(row.title)
    expect(reads()).toHaveLength(1)
    push({ type: "snapshot.clear" })
    push({ type: "settings", settings: { epoch: "next", account_key: "b", hotkey: "", apps: [] } })
    push({ type: "feed", items: [{ ...row, title: "Second mention" }] })
    expect(reads()).toHaveLength(1)
    expect(document.body.textContent).not.toContain("Second mention")
    act(() => openDetail({ kind: "feed", id: row.id }))
    expect(reads()).toHaveLength(2)
    expect(document.body.textContent).toContain("Second mention")
  } finally {
    act(() => root.unmount())
    openDetail(null)
    el.remove()
    client.dispose()
  }
})

it("starts the next Home with an empty, unlocked task draft when a reset lands mid-Add", () => {
  const sent: Outbound[] = []
  let receive!: (m: Inbound) => void
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (f) => { receive = f; return () => {} } })
  client.start()
  const push = (m: Inbound) => act(() => receive(m))
  const lists = (id: string): Inbound => ({ type: "tasks", lists: [{ id, name: id, source: "remy", writable: true, default: true }], tasks: [] })
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  try {
    push({ type: "connection", state: "online" })
    push(lists("a-list"))
    act(() => root.render(<TooltipProvider><RemyProvider client={client}><Tasks /></RemyProvider></TooltipProvider>))
    const input = () => el.querySelector<HTMLInputElement>('input[aria-label="New task"]')!
    const add = () => [...el.querySelectorAll("button")].find((b) => b.getAttribute("type") === "submit")!
    const type = (text: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), text)
      input().dispatchEvent(new Event("input", { bubbles: true }))
    })
    type("Call mom")
    act(() => add().click())
    expect(input().readOnly).toBe(true)
    push({ type: "snapshot.clear" })
    push({ type: "settings", settings: { epoch: "next", account_key: "b", hotkey: "", apps: [] } })
    push(lists("b-list"))
    expect(input().value).toBe("")
    expect(input().readOnly).toBe(false)
    type("Pay rent")
    act(() => add().click())
    expect(sent.filter((m) => m.type === "tasks.create").map((m) => (m as { task: { list: string; title: string } }).task)).toMatchObject([{ list: "a-list", title: "Call mom" }, { list: "b-list", title: "Pay rent" }])
  } finally {
    act(() => root.unmount())
    el.remove()
    client.dispose()
  }
})

it("settles a task Add that succeeds after its timeout so a second press can't duplicate it", () => {
  vi.useFakeTimers()
  const sent: Outbound[] = []
  let receive!: (m: Inbound) => void
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (f) => { receive = f; return () => {} } })
  client.start()
  const push = (m: Inbound) => act(() => receive(m))
  const list = { id: "a-list", name: "Inbox", source: "remy", writable: true, default: true }
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  try {
    push({ type: "connection", state: "online" })
    push({ type: "tasks", lists: [list], tasks: [] })
    act(() => root.render(<TooltipProvider><RemyProvider client={client}><Tasks /></RemyProvider></TooltipProvider>))
    const input = () => el.querySelector<HTMLInputElement>('input[aria-label="New task"]')!
    const add = () => [...el.querySelectorAll("button")].find((b) => b.getAttribute("type") === "submit")!
    const creates = () => sent.filter((m) => m.type === "tasks.create")
    const type = (text: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), text)
      input().dispatchEvent(new Event("input", { bubbles: true }))
    })
    type("Call mom")
    act(() => add().click())
    act(() => vi.advanceTimersByTime(16_000))
    expect(el.textContent).toContain("Check whether it went through")
    expect(add().disabled).toBe(false)
    push({ type: "tasks", id: creates()[0].id, lists: [list], tasks: [{ id: "t1", list: "a-list", title: "Call mom", done: false, due: Date.now() }] })
    expect(el.textContent).toContain("Call mom")
    expect(client.state.errors["tasks-add"]).toBeUndefined()
    expect(input().value).toBe("")
    expect(add().disabled).toBe(true)
    act(() => add().click())
    expect(creates()).toHaveLength(1)
  } finally {
    act(() => root.unmount())
    el.remove()
    client.dispose()
    vi.useRealTimers()
  }
})

function mountTasks() {
  vi.useFakeTimers()
  const sent: Outbound[] = []
  let receive!: (m: Inbound) => void
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (f) => { receive = f; return () => {} } })
  client.start()
  const push = (m: Inbound) => act(() => receive(m))
  const list = { id: "a-list", name: "Inbox", source: "remy", writable: true, default: true }
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  push({ type: "connection", state: "online" })
  push({ type: "tasks", lists: [list], tasks: [] })
  act(() => root.render(<TooltipProvider><RemyProvider client={client}><Tasks /></RemyProvider></TooltipProvider>))
  const input = () => el.querySelector<HTMLInputElement>('input[aria-label="New task"]')!
  const add = () => [...el.querySelectorAll("button")].find((b) => b.getAttribute("type") === "submit")!
  const submit = (text: string) => {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), text)
      input().dispatchEvent(new Event("input", { bubbles: true }))
    })
    act(() => add().click())
    act(() => vi.advanceTimersByTime(16_000))
  }
  const row = (title: string) => ({ id: title, list: "a-list", title, done: false, due: Date.now() })
  const unmount = () => {
    act(() => root.unmount())
    el.remove()
    client.dispose()
    vi.useRealTimers()
  }
  return { client, sent, push, list, el, input, add, submit, row, unmount }
}

it("keeps a newer timed-out Add's error and text when an older timed-out Add answers late", () => {
  const t = mountTasks()
  try {
    t.submit("Call mom")
    t.submit("Call dad")
    const [mom] = t.sent.filter((m) => m.type === "tasks.create")
    t.push({ type: "tasks", id: mom.id, lists: [t.list], tasks: [t.row("Call mom")] })
    expect(t.el.textContent).toContain("Call mom")
    expect(t.client.state.errors["tasks-add"]).toContain("Check whether it went through")
    expect(t.input().value).toBe("Call dad")
  } finally {
    t.unmount()
  }
})

it("settles a timed-out task Add whose late reply is older than the list already shown", () => {
  const t = mountTasks()
  try {
    t.submit("Call mom")
    const [create] = t.sent.filter((m) => m.type === "tasks.create")
    t.client.refreshTasks()
    const load = t.sent.filter((m) => m.type === "tasks.get").at(-1)!
    t.push({ type: "tasks", id: load.id, lists: [t.list], tasks: [t.row("Call mom")] })
    t.push({ type: "tasks", id: create.id, lists: [t.list], tasks: [t.row("Call mom")] })
    expect(t.client.state.errors["tasks-add"]).toBeUndefined()
    expect(t.input().value).toBe("")
    expect(t.add().disabled).toBe(true)
  } finally {
    t.unmount()
  }
})
