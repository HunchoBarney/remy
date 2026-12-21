// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { Proactive } from "@/components/proactive"
import { Fresh } from "@/components/stale"
import { TooltipProvider } from "@/components/ui/tooltip"
import { loadApplied } from "@/lib/card-apply"
import { RemyProvider } from "@/state"
import { RemyClient } from "./client"
import { mockCardOffers } from "./mock-cards"
import { writeSnapshot } from "./snapshot"
import type { CardType, Inbound, Part } from "./types"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate

beforeEach(() => {
  vi.useFakeTimers().setSystemTime(new Date(2026, 11, 1, 12))
  localStorage.clear()
})

let unmount: () => void
afterEach(() => {
  unmount?.()
  vi.useRealTimers()
})

function reopen(type: CardType, part: Part = "brain") {
  const at = Date.now()
  const suggestion = mockCardOffers(at).find((s) => s.card?.type === type)!
  const from = new Date(at).setHours(0, 0, 0, 0)
  const to = from + 3 * 86_400_000
  const list = (id: string) => ({ id, name: id, source: part === "mac" ? "mac" : "remy", default: true, writable: true })
  const calendar = (id: string) => ({ ...list(id), shown: true, color: "#507EEC" })
  writeSnapshot({
    v: 2, key: "preview", suggestions: { at, items: [suggestion], used: 1 },
    tasks: { at, parts: { [part]: { lists: [list("old-list")], tasks: [] } } },
    calendar: { at, from, to, parts: { [part]: { calendars: [calendar("old-calendar")], events: [] } } },
  })
  const writes: string[] = []
  let receive: (message: Inbound) => void
  const client = new RemyClient({
    subscribe(listener) { receive = listener; return () => {} },
    send(message) {
      if (message.type !== "tasks.create" && message.type !== "calendar.create") return
      writes.push(message.type === "tasks.create" ? message.task.list : message.event.calendar)
      receive({ type: "ok", id: message.id, made: { id: message.id, verified: true, undo: false } })
    },
  })
  client.start()
  const push = (message: Inbound) => act(() => receive(message))
  push({ type: "connection", state: "online" })
  push({ type: "settings", settings: { epoch: "fixture", hotkey: "", apps: [] } })
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  unmount = () => { act(() => root.unmount()); el.remove(); client.dispose() }
  act(() => root.render(
    <RemyProvider client={client}>
      <TooltipProvider><Fresh parts={["suggestions"]}><Proactive cards onChat={() => {}} /></Fresh></TooltipProvider>
    </RemyProvider>,
  ))
  push({ type: "suggestions", suggestions: [suggestion], used: 1 })
  expect(client.state.stale.suggestions).toBeUndefined()
  const add = async () => {
    const button = [...el.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Add "))!
    expect(button).toBeTruthy()
    await act(async () => button.click())
  }
  return {
    add, writes, push, suggestion, el,
    tasks: { type: "tasks", part, lists: [list("new-list")], tasks: [] } satisfies Inbound,
    calendar: { type: "calendar", part, from, to, calendars: [calendar("new-calendar")], events: [] } satisfies Inbound,
  }
}

it("does not republish a retired card's receipt after a Home reset", async () => {
  const { push, tasks, el, writes, suggestion } = reopen("bill")
  push(tasks)
  const add = [...el.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Add "))!
  await act(async () => {
    add.click()
    push({ type: "snapshot.clear" })
    localStorage.clear()
  })
  expect(writes).toHaveLength(1)
  expect(loadApplied()[suggestion.id]).toBeUndefined()
})

it.each(["bill", "event"] as const)("waits for only the %s card's destination, then requires a new Add", async (type) => {
  const { add, writes, push, suggestion, tasks, calendar } = reopen(type)
  await add()
  expect(writes).toEqual([])
  expect(loadApplied()[suggestion.id]).toBeUndefined()
  push(type === "bill" ? tasks : calendar)
  expect(writes).toEqual([])
  await add()
  expect(writes).toEqual([type === "bill" ? "new-list" : "new-calendar"])
})

it.each(["tasks", "calendar"] as const)("holds the entire mixed card when %s refreshes first", async (first) => {
  const { add, writes, push, tasks, calendar } = reopen("appointment")
  push(first === "tasks" ? tasks : calendar)
  await add()
  expect(writes).toEqual([])
  push(first === "tasks" ? calendar : tasks)
  expect(writes).toEqual([])
  await add()
  expect(writes).toEqual(["new-calendar", "new-list"])
})

it("does not require a stale list after its step is unchecked", async () => {
  const { add, writes, push, calendar, el } = reopen("appointment")
  push(calendar)
  const boxes = el.querySelectorAll<HTMLButtonElement>('ul[aria-label="What one yes adds"] [role="checkbox"]')
  act(() => boxes[1].click())
  await add()
  expect(writes).toEqual(["new-calendar"])
})

it("does not release an empty saved Mac calendar on a Brain update or an unrelated range", async () => {
  const { add, writes, push, calendar } = reopen("event", "mac")
  push({ ...calendar, part: "brain", calendars: [] })
  push({ ...calendar, from: calendar.from - 86_400_000 })
  await add()
  expect(writes).toEqual([])
  push(calendar)
  expect(writes).toEqual([])
  await add()
  expect(writes).toEqual(["new-calendar"])
})

it.each(["brain", "mac"] as const)("an events-only %s reply cannot confirm the saved calendar", async (part) => {
  const { add, writes, push, calendar } = reopen("event", part)
  if (part === "mac") push({ ...calendar, part: "brain", calendars: [] })
  push({ ...calendar, calendars: undefined } as unknown as Inbound)
  await add()
  expect(writes).toEqual([])
  push(calendar)
  expect(writes).toEqual([])
  await add()
  expect(writes).toEqual(["new-calendar"])
})
