// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { MotionConfig } from "motion/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { FeedItem, Inbound, Outbound, Suggestion, Task } from "@/bridge/types"
import { openDetail, useDetail } from "@/lib/detail"
import { RemyProvider } from "@/state"
import { TooltipProvider } from "./ui/tooltip"
import { DetailHost } from "./details"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
// happy-dom cancels Web Animations by rejecting their promise, which Motion leaves unhandled; let Motion animate in JS instead.
delete (Element.prototype as Partial<Element>).animate

function Probe() {
  const detail = useDetail()
  return <i data-testid="probe" data-open={detail?.id ?? ""} />
}

const unmounts: (() => void)[] = []
afterEach(() => { act(() => openDetail(null)); unmounts.splice(0).forEach((u) => u()) })

describe("an open card whose item leaves the list (KAR-502)", () => {
  it("closes the card instead of leaving Home pointing at an item that's gone", () => {
    let push: (m: Inbound) => void = () => {}
    const client = new RemyClient({ send: () => {}, subscribe: (l) => { push = l; return () => {} } })
    client.start()
    const el = document.createElement("div")
    document.body.append(el)
    const root = createRoot(el)
    act(() => root.render(<MotionConfig reducedMotion="always"><RemyProvider client={client}><Probe /><DetailHost container={document.body} go={() => {}} /></RemyProvider></MotionConfig>))
    unmounts.push(() => { act(() => root.unmount()); el.remove() })
    const offer: Suggestion = { id: "s-deck", kind: "follow_up", title: "Send Sam the Q4 deck", at: 1, source: [{ from: { name: "Sam Lee" }, at: 1, app: "slack", text: "Can you send the deck?" }] }
    act(() => push({ type: "suggestions", suggestions: [offer] }))
    act(() => openDetail({ kind: "suggestion", id: "s-deck" }))
    expect(document.body.textContent).toContain("Send Sam the Q4 deck")
    expect(el.querySelector("[data-testid=probe]")!.getAttribute("data-open")).toBe("s-deck")
    act(() => push({ type: "suggestions", suggestions: [] }))
    expect(el.querySelector("[data-testid=probe]")!.getAttribute("data-open")).toBe("")
  })
})

it("keeps an opened email in full when the list behind it is refreshed, and reads it again", () => {
  let push: (m: Inbound) => void = () => {}
  const sent: Outbound[] = []
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (l) => { push = l; return () => {} } })
  client.start()
  const say = (m: Inbound) => act(() => push(m))
  const reads = () => sent.filter((m) => m.type === "feed.detail")
  const answer = (text: string) => say({ type: "feed.detail", id: reads().at(-1)!.id, item: { ...email, thread: [{ app: "gmail", from: { name: "Dana Wu" }, at: 1, text }] } })
  const email: FeedItem = { id: "gmail:work:1", app: "gmail", kind: "reply", at: 1, title: "Contract", snippet: "Two changes", from: { name: "Dana Wu", handle: "dana@acme.co" } }
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  act(() => root.render(<TooltipProvider><MotionConfig reducedMotion="always"><RemyProvider client={client}><DetailHost container={document.body} go={() => {}} /></RemyProvider></MotionConfig></TooltipProvider>))
  unmounts.push(() => { act(() => root.unmount()); el.remove(); client.dispose() })
  say({ type: "connection", state: "online" })
  say({ type: "features", types: ["feed.detail"] })
  say({ type: "feed", items: [email] })
  act(() => openDetail({ kind: "feed", id: email.id }))
  answer("Two changes, and a 60 day exit.")
  expect(document.body.textContent).toContain("a 60 day exit")
  say({ type: "feed", items: [{ ...email }] })
  expect(document.body.textContent).toContain("a 60 day exit")
  expect(reads()).toHaveLength(2)
  answer("Two changes, and a 90 day exit.")
  expect(document.body.textContent).toContain("a 90 day exit")
  expect(reads()).toHaveLength(2)
})

it("refreshes errand help for the same task after edits and ignores retired replies", () => {
  let push: (m: Inbound) => void = () => {}
  const sent: Outbound[] = []
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (l) => { push = l; return () => {} } })
  client.start()
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  act(() => root.render(<TooltipProvider><MotionConfig reducedMotion="always"><RemyProvider client={client}><DetailHost container={document.body} go={() => {}} /></RemyProvider></MotionConfig></TooltipProvider>))
  unmounts.push(() => { act(() => root.unmount()); el.remove(); client.dispose() })
  const say = (message: Inbound) => act(() => push(message))
  const lists = [{ id: "apple", name: "Home", source: "mac", writable: true }]
  let item: Task = { id: "filters", list: "apple", title: "Buy filters", notes: "First model" }
  const sync = (patch: Partial<Task> = {}) => {
    item = { ...item, ...patch }
    say({ type: "tasks", part: "mac", lists, tasks: [item] })
  }
  const reads = () => sent.filter((m) => m.type === "task.errand")
  const answer = (n: number, text: string) => say({ type: "errand", id: reads()[n]!.id, task: item.id,
    checked_at: Date.now(), facts: [{ label: "What you need", text, source: { url: "https://parts.example/filters" } }],
    options: [], next: { kind: "save_note", label: "Save this answer" } })
  const visible = () => document.body.textContent
  say({ type: "connection", state: "online" })
  say({ type: "features", types: ["task.errand", "task.help"] })
  sync()
  act(() => openDetail({ kind: "task", id: item.id }))
  answer(0, "First compatible filter")
  sync()
  expect(reads()).toHaveLength(1)
  expect(visible()).toContain("First compatible filter")
  act(() => { [...document.querySelectorAll("button")].find((b) => b.textContent === "Save this answer")!.click() })
  const help = sent.find((m) => m.type === "task.help")!
  expect(visible()).toContain("On it")

  sync({ notes: "Second model" })
  expect(visible()).not.toContain("First compatible filter")
  expect(visible()).not.toContain("On it")
  expect(reads()[1]?.task.notes).toBe("Second model")
  sync({ due: new Date(2031, 0, 3).getTime() })
  expect(reads()[2]?.task.due).toBe(item.due)
  answer(2, "Filter by the deadline")
  answer(1, "Obsolete answer")
  say({ type: "error", id: help.id!, error: "Obsolete help error" })
  expect(visible()).toContain("Filter by the deadline")
  expect(visible()).not.toMatch(/Obsolete answer|Obsolete help error/)
  sync({ due_all_day: true })
  expect(reads()[3]?.task.due_all_day).toBe(true)
  expect(visible()).not.toContain("Filter by the deadline")
  sync({ title: "Order a cartridge" })
  expect(reads()[4]?.task.title).toBe("Order a cartridge")
  answer(3, "Another obsolete answer")
  expect(visible()).not.toContain("Another obsolete answer")
  answer(4, "Correct cartridge")
  expect(visible()).toContain("Correct cartridge")
  expect(reads()).toHaveLength(5)
})

function mountErrandCard() {
  let push: (message: Inbound) => void = () => {}
  const sent: Outbound[] = []
  const client = new RemyClient({ send: (message) => sent.push(message), subscribe: (listener) => { push = listener; return () => {} } })
  client.start()
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  act(() => root.render(<TooltipProvider><MotionConfig reducedMotion="always"><RemyProvider client={client}><DetailHost container={document.body} go={() => {}} /></RemyProvider></MotionConfig></TooltipProvider>))
  unmounts.push(() => { act(() => root.unmount()); el.remove(); client.dispose() })
  const say = (message: Inbound) => act(() => push(message))
  say({ type: "connection", state: "online" })
  say({ type: "features", types: ["task.errand", "task.errand.cancel", "task.help"] })
  return { say, sent, client }
}

const lookupTimeout = "This is taking longer than expected."
const filterTask = { id: "parts", list: "apple", title: "Buy a filter", notes: "First model" }
const filterLists = [{ id: "apple", name: "Home", source: "mac", writable: true }] as const

it.each([false, true])("uses a late errand answer after Home stops waiting (Retry: %s)", (retry) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  try {
    const { say, sent, client } = mountErrandCard()
    const reads = () => sent.filter((message) => message.type === "task.errand")
    const detail = { kind: "task", id: filterTask.id } as const
    say({ type: "tasks", part: "mac", lists: [...filterLists], tasks: [filterTask] })
    act(() => openDetail(detail))
    const request = reads()[0]!
    act(() => { vi.advanceTimersByTime(15_000) })
    expect(client.state.errors["errand-parts"]).toBe(lookupTimeout)
    expect(sent.filter((message) => message.type === "task.errand.cancel")).toEqual([])
    if (retry) {
      const button = [...document.querySelectorAll("button")].find((element) => element.textContent === "Retry")!
      act(() => button.click())
      expect(client.state.errors["errand-parts"]).toBeUndefined()
      expect(reads()).toEqual([request])
    }
    act(() => { vi.advanceTimersByTime(5_000) })
    say({ type: "errand", id: request.id, task: filterTask.id, checked_at: Date.now(), options: [],
      facts: [{ label: "What you need", text: "Compatible filter", source: { url: "https://parts.example/filters" } }] })
    expect(client.state.errors["errand-parts"]).toBeUndefined()
    expect(document.body.textContent).toContain("Compatible filter")
    act(() => openDetail(null))
    act(() => openDetail(detail))
    expect(document.body.textContent).toContain("Compatible filter")
    expect(reads()).toEqual([request])
    expect(sent.filter((message) => message.type === "task.errand.cancel")).toEqual([])
  } finally {
    vi.useRealTimers()
  }
})

it.each([
  { at: 12_000, deleted: false },
  { at: 16_000, deleted: false },
  { at: 16_000, deleted: true },
])("cancels a closed card's obsolete errand at $at ms (deleted: $deleted)", ({ at, deleted }) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  try {
    const { say, sent, client } = mountErrandCard()
    const sync = (tasks: Task[]) => say({ type: "tasks", part: "mac", lists: [...filterLists], tasks })
    sync([filterTask])
    act(() => openDetail({ kind: "task", id: filterTask.id }))
    const request = sent.find((message) => message.type === "task.errand")!
    act(() => openDetail(null))
    act(() => { vi.advanceTimersByTime(at) })
    expect(client.state.errors["errand-parts"]).toBe(at > 15_000 ? lookupTimeout : undefined)
    expect(sent.filter((message) => message.type === "task.errand.cancel")).toEqual([])
    sync(deleted ? [] : [{ ...filterTask, notes: "Second model" }])
    expect(sent.filter((message) => message.type === "task.errand.cancel")).toEqual([
      { type: "task.errand.cancel", id: request.id, task: filterTask.id },
    ])
    act(() => { vi.advanceTimersByTime(20_000 - at) })
    say({ type: "errand", id: request.id, task: filterTask.id, checked_at: Date.now(), options: [],
      facts: [{ label: "What you need", text: "Obsolete filter", source: { url: "https://parts.example/filters" } }] })
    expect(client.state.errands[filterTask.id]).toBeUndefined()
    expect(client.state.errors["errand-parts"]).toBeUndefined()
    expect(sent.filter((message) => message.type === "task.errand")).toEqual([request])
  } finally {
    vi.useRealTimers()
  }
})

it("cancels an in-flight errand after a closed card's task is edited or deleted", () => {
  const { say, sent } = mountErrandCard()
  const lists = [{ id: "apple", name: "Home", source: "mac", writable: true }]
  const first = { id: "parts", list: "apple", title: "Buy a filter", notes: "First model" }
  const second = { ...first, notes: "Second model" }
  const sync = (tasks: Task[]) => say({ type: "tasks", part: "mac", lists, tasks })
  const reads = () => sent.filter((message) => message.type === "task.errand")
  const cancels = () => sent.filter((message) => message.type === "task.errand.cancel")
  sync([first])
  act(() => openDetail({ kind: "task", id: first.id }))
  act(() => openDetail(null))
  sync([{ ...first }])
  expect(cancels()).toHaveLength(0)
  sync([second])
  expect(reads()).toHaveLength(1)
  expect(cancels()).toEqual([{ type: "task.errand.cancel", id: reads()[0]!.id, task: first.id }])
  act(() => openDetail({ kind: "task", id: second.id }))
  expect(reads()[1]?.task.notes).toBe(second.notes)
  act(() => openDetail(null))
  sync([])
  expect(reads()).toHaveLength(2)
  expect(cancels().at(-1)).toEqual({ type: "task.errand.cancel", id: reads()[1]!.id, task: second.id })
})

it("keeps a retried errand action disabled while the error clears and through reopening", () => {
  const { say, sent } = mountErrandCard()
  const item = { id: "parts", list: "apple", title: "Buy a filter" }
  const detail = { kind: "task", id: item.id } as const
  const press = (label: string) => [...document.querySelectorAll("button")].find((button) => button.textContent === label)!
  const help = () => sent.filter((message) => message.type === "task.help")
  const answer = () => say({ type: "errand", id: sent.filter((message) => message.type === "task.errand").at(-1)!.id,
    task: item.id, checked_at: Date.now(), options: [], next: { kind: "save_note", label: "Save this answer" },
    facts: [{ label: "What you need", text: "Compatible filter", source: { url: "https://parts.example/filters" } }] })
  say({ type: "tasks", part: "mac", lists: [{ id: "apple", name: "Home", source: "mac", writable: true }], tasks: [item] })
  act(() => openDetail(detail))
  answer()
  act(() => press("Save this answer").click())
  say({ type: "error", id: help()[0]!.id!, error: "Please try again." })
  answer()
  expect(document.body.textContent).toContain("Please try again.")
  act(() => press("Save this answer").click())
  expect(document.body.textContent).not.toContain("Please try again.")
  expect(press("On it").disabled).toBe(true)
  act(() => openDetail(null))
  act(() => openDetail(detail))
  act(() => press("On it").click())
  expect(help()).toHaveLength(2)
  say({ type: "ok", id: help()[1]!.id })
  expect(press("On it").disabled).toBe(true)
})

it("gives the cursor back when a card closes, takes it when opened again mid-fade, and leaves it on the page when where it was has gone", async () => {
  let push: (m: Inbound) => void = () => {}
  const client = new RemyClient({ send: () => {}, subscribe: (l) => { push = l; return () => {} } })
  client.start()
  const el = document.body.appendChild(document.createElement("div")), root = createRoot(el)
  const show = (box: boolean) => act(() => root.render(<MotionConfig reducedMotion="always"><RemyProvider client={client}><main data-page>{box && <textarea />}</main><DetailHost container={document.body} go={() => {}} /></RemyProvider></MotionConfig>))
  show(true)
  unmounts.push(() => { act(() => root.unmount()); el.remove(); client.dispose() })
  act(() => push({ type: "suggestions", suggestions: [{ id: "s-deck", kind: "follow_up", title: "Send Sam the Q4 deck", at: 1, source: [] }] }))
  const settle = () => act(async () => { await new Promise((done) => setTimeout(done, 50)) })
  const open = async () => {
    act(() => openDetail({ kind: "suggestion", id: "s-deck" }))
    await settle()
    expect(document.querySelector("[role=dialog]")!.contains(document.activeElement)).toBe(true)
  }
  const box = el.querySelector("textarea")!
  box.focus()
  await open()
  act(() => openDetail(null))
  expect(document.activeElement).toBe(box)
  await settle()
  expect(document.activeElement).toBe(box)
  expect(document.querySelector("[role=dialog]")).not.toBeNull()
  await open()
  show(false)
  act(() => openDetail(null))
  await settle()
  expect(document.activeElement).toBe(el.querySelector("main"))
})

it.each([true, false])("lists what to look at before an event when it is asked to (%s)", (prep) => {
  let push: (m: Inbound) => void = () => {}
  const client = new RemyClient({ send: () => {}, subscribe: (l) => { push = l; return () => {} } })
  client.start()
  const el = document.body.appendChild(document.createElement("div")), root = createRoot(el)
  act(() => root.render(<TooltipProvider><MotionConfig reducedMotion="always"><RemyProvider client={client}><DetailHost container={document.body} go={() => {}} prep={prep} /></RemyProvider></MotionConfig></TooltipProvider>))
  unmounts.push(() => { act(() => root.unmount()); el.remove(); client.dispose() })
  const from = new Date().setHours(0, 0, 0, 0), start = Date.now()
  act(() => push({ type: "connection", state: "online" }))
  client.state = { ...client.state, calendar: { ...client.state.calendar!, from, to: from + 2 * 86_400_000, calendars: [], events: [{ id: "board", calendar: "work", title: "Board prep", start, end: start + 3_600_000, prep: [{ kind: "thread", app: "slack", title: "Q4 deck" }] }] } }
  act(() => openDetail({ kind: "event", id: "board" }))
  expect(document.body.textContent).toContain("Board prep")
  expect(document.body.textContent!.includes("Q4 deck")).toBe(prep)
})
