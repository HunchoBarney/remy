// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { mockCardOffers } from "@/bridge/mock-cards"
import type { Bridge, CalendarSource, Inbound, Suggestion, TaskList } from "@/bridge/types"
import { applyCard, loadApplied, saveApplied } from "@/lib/card-apply"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { TypedCardView } from "./typed-card"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: (() => void)[] = []
afterEach(() => roots.splice(0).forEach((unmount) => unmount()))

function mount(s: Suggestion, client = new RemyClient({ send: () => {}, subscribe: () => () => {} } satisfies Bridge)) {
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  act(() => root.render(<RemyProvider client={client}><TooltipProvider><TypedCardView s={s} card={s.card!} feedback={null} /></TooltipProvider></RemyProvider>))
  roots.push(() => { act(() => root.unmount()); el.remove(); client.dispose() })
  return el
}

const shown = (el: HTMLElement) => [...el.querySelectorAll("[data-writes]")].map((n) => n.textContent)
const where = {
  calendars: [{ id: "mac:home", name: "Home", source: "mac", color: "#000", writable: true, shown: true, default: true } satisfies CalendarSource],
  lists: [{ id: "mac:reminders", name: "Reminders", source: "mac", writable: true, default: true } satisfies TaskList],
  tasks: [],
}

async function written(s: Suggestion, exact: boolean) {
  const sent: Record<string, any>[] = []
  let n = 0
  const client = { cardWrite: async (m: Record<string, any>) => { sent.push(m); n++; return { type: "ok", id: "x", made: { id: "mac:" + n, activity: "a" + n, verified: true, undo: true } } } }
  const card = s.card!
  await applyCard(client as never, s.id, card, new Set(card.steps.filter((step) => step.checked).map((step) => step.id)), where, 0, { exact })
  return sent.map((m) => m.type === "calendar.create" ? "“" + m.event.title + "”" + (m.event.place ? " at " + m.event.place : "") : "“" + m.task.title + "”")
}

function appointment() {
  localStorage.clear()
  const s = mockCardOffers(Date.now()).find((offer) => offer.card?.type === "appointment")!
  const writes: string[] = []
  let receive!: (message: Inbound) => void
  const client = new RemyClient({
    subscribe(listener) { receive = listener; return () => {} },
    send(message) {
      if (message.type !== "tasks.create" && message.type !== "calendar.create") return
      writes.push(message.type === "tasks.create" ? message.task.list : message.event.calendar)
      receive({ type: "ok", id: message.id, made: { id: message.id, verified: true, undo: false } })
    },
  })
  client.start()
  receive({ type: "connection", state: "online" })
  const tasks = { type: "tasks", part: "mac", lists: where.lists, tasks: [] } satisfies Inbound
  const from = new Date().setHours(0, 0, 0, 0)
  const calendar = { type: "calendar", part: "mac", from, to: from + 3 * 86_400_000, calendars: where.calendars, events: [] } satisfies Inbound
  const el = mount(s, client)
  roots.push(() => saveApplied({ suggestion: s.id, remove: true }))
  const add = () => [...el.querySelectorAll("button")].find((button) => button.textContent === "Add 2 items")!
  const push = (message: Inbound) => act(() => receive(message))
  return { push, calendar, tasks, add, el, writes, s, client }
}

it.each(["calendar", "list"])("waits for an absent %s and a new Add before submitting both steps", async (missing) => {
  const { push, calendar, tasks, add, el, writes, s, client } = appointment()
  push(missing === "calendar" ? tasks : calendar)
  expect(client.state.stale[missing === "calendar" ? "calendar" : "tasks"]).toBeUndefined()
  expect(el.textContent).toContain(missing === "calendar" ? "Waiting for a calendar" : "Waiting for a reminders list")
  expect(add().disabled).toBe(true)
  await act(async () => add().click())
  expect(writes).toEqual([])
  expect(loadApplied()[s.id]).toBeUndefined()
  push(missing === "calendar" ? calendar : tasks)
  expect(writes).toEqual([])
  expect(add().disabled).toBe(false)
  await act(async () => add().click())
  expect(writes).toEqual(["mac:home", "mac:reminders"])
  expect(loadApplied()[s.id].steps).toHaveLength(2)
  await act(async () => { await vi.dynamicImportSettled() })
  expect(el.querySelectorAll('ul[aria-label="What Remy added"] li')).toHaveLength(2)
})

it.each(["calendar", "list"])("requires a fresh press if the writable %s changes during Add", async (changed) => {
  const { push, calendar, tasks, add, writes, s } = appointment()
  push(calendar)
  push(tasks)
  const pressed = add()
  pressed.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))
  push(changed === "calendar" ? { ...calendar, calendars: [{ ...where.calendars[0], id: "mac:work" }] }
    : { ...tasks, lists: [{ ...where.lists[0], id: "mac:work" }] })
  expect(pressed.isConnected).toBe(false)
  await act(async () => {
    pressed.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }))
    pressed.click()
  })
  expect(writes).toEqual([])
  expect(loadApplied()[s.id]).toBeUndefined()
  await act(async () => add().click())
  expect(writes).toEqual(changed === "calendar" ? ["mac:work", "mac:reminders"] : ["mac:home", "mac:work"])
})

it.each(["same", "different"])("checks a %s list received before Add rerenders", async (change) => {
  const { push, calendar, tasks, add, writes, s } = appointment()
  push(calendar)
  push(tasks)
  const pressed = add()
  await act(async () => {
    push({ ...tasks, lists: [{ ...where.lists[0], id: change === "same" ? "mac:reminders" : "mac:work" }] })
    expect(pressed.isConnected).toBe(true)
    pressed.click()
  })
  expect(writes).toEqual(change === "same" ? ["mac:home", "mac:reminders"] : [])
  if (change === "different") expect(loadApplied()[s.id]).toBeUndefined()
})

it("keeps the same Add through an equivalent refresh and an unchecked list change", async () => {
  const { push, calendar, tasks, el, writes } = appointment()
  push(calendar)
  push(tasks)
  const boxes = el.querySelectorAll<HTMLButtonElement>('ul[aria-label="What one yes adds"] [role="checkbox"]')
  act(() => boxes[1].click())
  const pressed = [...el.querySelectorAll("button")].find((button) => button.textContent === "Add 1 item")!
  push({ ...calendar, calendars: [{ ...where.calendars[0], color: "#fff" }] })
  push({ ...tasks, lists: [{ ...where.lists[0], id: "mac:work" }] })
  expect(pressed.isConnected).toBe(true)
  await act(async () => pressed.click())
  expect(writes).toEqual(["mac:home"])
})

it("holds a local event and remote reminder offline until a new Add after reconnecting", async () => {
  const { push, calendar, tasks, add, el, writes, s } = appointment()
  push(calendar)
  push({ ...tasks, part: "brain", lists: [{ ...where.lists[0], id: "remote", source: "remy" }] })
  expect(add().disabled).toBe(false)
  push({ type: "connection", state: "offline" })
  expect(add().disabled).toBe(true)
  expect(el.textContent).toContain("Wait for Remy to reconnect")
  await act(async () => add().click())
  expect(writes).toEqual([])
  expect(loadApplied()[s.id]).toBeUndefined()
  push({ type: "connection", state: "online" })
  expect(writes).toEqual([])
  expect(add().disabled).toBe(false)
  await act(async () => add().click())
  expect(writes).toEqual(["mac:home", "remote"])
})

it("still adds both items to local Mac destinations offline", async () => {
  const { push, calendar, tasks, add, writes } = appointment()
  push(calendar)
  push(tasks)
  push({ type: "connection", state: "offline" })
  expect(add().disabled).toBe(false)
  await act(async () => add().click())
  expect(writes).toEqual(["mac:home", "mac:reminders"])
})

describe("a typed card shows what its yes writes (KAR-376)", () => {
  it("keeps quoted facts above the detail target and shows their source on focus", async () => {
    const s = mockCardOffers(0)[0]
    const el = mount(s)
    const fact = el.querySelector<HTMLElement>("dd [data-slot=tooltip-trigger]")!
    expect(fact.classList.contains("relative") && fact.classList.contains("z-[2]")).toBe(true)
    await act(async () => fact.focus())
    expect(document.querySelector("[role=tooltip]")?.textContent).toContain(s.card!.facts.find(f => f.quote)!.quote)
  })

  it("lists every title and location exactly as the yes sends them, with amounts and links left out and with them included", async () => {
    let ticked = 0
    for (const s of mockCardOffers(0)) {
      const el = mount(s)
      expect(shown(el), s.card!.title).toEqual(await written(s, false))
      const box = [...el.querySelectorAll("label")].find((label) => label.textContent?.includes("Include amounts and email links"))?.querySelector("button")
      if (!box) continue
      act(() => box.click())
      ticked++
      expect(shown(el), s.card!.title + " (included)").toEqual(await written(s, true))
      expect(shown(el)).not.toEqual(await written(s, false))
    }
    expect(ticked).toBeGreaterThan(0)
  })
})
