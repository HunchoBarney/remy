// @vitest-environment happy-dom
import { act, useState } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { mockCardOffers } from "@/bridge/mock-cards"
import { writeSnapshot } from "@/bridge/snapshot"
import type { ConnectedApp, Inbound, Task, TaskList } from "@/bridge/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { dueAt } from "@/lib/format"
import { task } from "@/work/from-core"
import { MockWork } from "@/work/mock"
import { WorkProvider, WorkStore } from "@/work/store"
import { HomeArea, HomeSide } from "./home"
import { snoozes } from "./reminders"
import { Route } from "./route"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
vi.mock("@number-flow/react", () => ({ default: ({ value }: { value: number }) => value }))
delete (Element.prototype as Partial<Element>).animate
let root: Root | undefined
const source = new MockWork("live")
const close = () => { act(() => root?.unmount()); document.body.innerHTML = ""; localStorage.clear() }
afterEach(close)

let push: (...messages: object[]) => Promise<void>
let send = vi.fn()
async function open(page: string | undefined, work: MockWork, ...messages: object[]) {
  let receive: (message: Inbound) => void = () => {}
  push = (...messages) => act(async () => { for (const message of messages) receive(message as Inbound) })
  send = vi.fn()
  const client = new RemyClient({ send, subscribe: (l) => { receive = l; return () => {} } })
  client.start()
  const el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  function Page() {
    const [route] = useState(() => new Route({ area: "home", page }))
    return <><HomeSide route={route} /><main><HomeArea route={route} container={null} /></main></>
  }
  await act(async () => root!.render(<TooltipProvider><RemyProvider client={client}><WorkProvider store={new WorkStore(work)}><Page /></WorkProvider></RemyProvider></TooltipProvider>))
  await push({ type: "connection", state: "online" }, ...messages)
  return el
}

const gmail = { type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected" }] }
const mail = (n: number, more = {}) => ({ id: "f" + n, app: "gmail", kind: "reply", from: { name: "Person " + n }, title: "Question " + n, at: Date.now() - n, ...more })

it("counts what waits on him the same in the sidebar, on Home and on the Needs you page, and shows Remy's draft on both", async () => {
  const feed = { type: "feed", items: [mail(1, { draft: "Yes, Tuesday works." }), mail(2, { kind: "promised", reply_expected: false }), mail(3, { kind: "waiting" }), mail(4, { app: "github", kind: "review", bundle: "github" })] }
  const requests = source.read().requests.length
  expect(requests).toBeGreaterThan(0)
  for (const page of [undefined, "needs"]) {
    const el = await open(page, source, gmail, feed)
    const main = el.querySelector("main")!
    const counted = [...el.querySelectorAll("[role=navigation] button")].find((b) => b.textContent!.startsWith("Needs you"))!
    expect(counted.textContent).toBe("Needs you" + (requests + 2))
    if (!page) expect(main.textContent).toContain(requests + 2 + " total")
    else {
      expect(main.querySelector('[aria-label="Direction"]')?.textContent).toBe(`For you ${requests + 2}Waiting on others 1`)
      const cards = [...main.querySelectorAll("article")]
      expect(cards).toHaveLength(requests)
      expect(cards.at(-1)!.compareDocumentPosition(main.querySelector("[data-item]")!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
      expect(main.querySelectorAll("[data-item]")).toHaveLength(2)
    }
    const row = main.querySelector('[data-item="f1"]')!
    expect(row.textContent).toContain("↳ Draft Yes, Tuesday works.")
    expect(row.textContent).toContain("Review")
    close()
  }
})

it("counts a call that needs his yes once everywhere, and shows its card above the requests", async () => {
  const feed = { type: "feed", items: [mail(1), mail(3, { kind: "waiting" })] }, at = Date.now()
  const call = { id: "c1", direction: "out", kind: "business", who: "Juniper Room", number: "+14155550142", purpose: "ask for a table", action: "a1", state: "asking", at }
  const work = new MockWork("live"), read = work.read()
  work.read = ((now) => () => now)({ ...read, requests: [...read.requests, { id: "call_c1_a1", agent: "remy", kind: "call" as const, title: "Call Juniper Room?", yes: "Call", at, thread: "thr_call_c1" }] })
  await import("@/components/phone-cards")
  for (const page of [undefined, "needs"]) {
    const el = await open(page, work, gmail, feed, { type: "features", types: ["phone.v1"] })
    const { id } = send.mock.calls.map(([m]) => m).find((m) => m.type === "phone.get")
    await push({ type: "phone", id, phone: { number: "+14155550100", pin_set: true, quiet: { from: "22:00", to: "08:00" }, call_me: true, other_phones: false, calls_for_you: true, day_minutes: 60, used_minutes: 12, calls: [call], requests: [] } })
    const main = el.querySelector("main")!, total = read.requests.length + 2
    expect([...el.querySelectorAll("[role=navigation] button")].find((b) => b.textContent!.startsWith("Needs you"))!.textContent).toBe("Needs you" + total)
    expect(main.textContent).toContain(page ? `For you ${total}` : `${total} total`)
    const shown = () => main.querySelectorAll("[role=group][aria-label='Phone call: Juniper Room']")
    await vi.waitFor(async () => { await act(async () => {}); expect(shown().length).toBeGreaterThan(0) })
    const cards = shown()
    expect(cards).toHaveLength(1)
    expect(main.querySelector("article[aria-label='Call Juniper Room?']")).toBeNull()
    expect(cards[0].compareDocumentPosition(main.querySelector("article")!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    close()
  }
}, 30_000)

it("keeps the total and the way to the page on Home when only request cards wait", async () => {
  const el = await open(undefined, source, gmail, { type: "feed", items: [] })
  const needs = el.querySelector('main section[aria-label="Needs you"]')!
  expect(needs.textContent).toContain(source.read().requests.length + " total")
  await act(async () => [...needs.querySelectorAll("button")].find((b) => b.textContent === "See all")!.click())
  expect(el.querySelector('main section[aria-label="Waiting on you"]')).not.toBeNull()
})

it("keeps an answer he is typing into a request when the first mail row arrives", async () => {
  const el = await open(undefined, source, gmail, { type: "feed", items: [] })
  const field = el.querySelector<HTMLInputElement>("main article input")!
  await push({ type: "feed", items: [mail(1)] })
  expect(el.querySelector('[data-item="f1"]')).not.toBeNull()
  expect(el.querySelector("main article input")).toBe(field)
})

it("says so, with Retry, when what the bots asked for hasn't loaded after 10 seconds", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  try {
    const work = new MockWork("empty"), reload = vi.fn()
    work.read = ((now) => () => now)({ ...work.read(), loading: true })
    const main = (await open("needs", Object.assign(work, { reload }), gmail, { type: "feed", items: [] })).querySelector("main")!
    const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
    await pass(9_900)
    expect(main.querySelector('[data-slot="skeleton"]')).not.toBeNull()
    await pass(200)
    expect(main.querySelector('[data-slot="skeleton"]')).toBeNull()
    expect(main.querySelector("[role=alert]")!.textContent).toContain("Couldn’t load what your bots asked for")
    await act(async () => main.querySelector<HTMLButtonElement>("[role=alert] button")!.click())
    expect(reload).toHaveBeenCalledOnce()
    expect(main.querySelector('[data-slot="skeleton"]')).not.toBeNull()
  } finally { vi.useRealTimers() }
})

it("says nothing needs him only once everything was read and no card waits", async () => {
  const says = async (from: MockWork, ...messages: object[]) => {
    const text = (await open("needs", from, ...messages)).querySelector("main")!.textContent!
    close()
    return /Nothing needs you|No items to show/.test(text)
  }
  const none = new MockWork("empty"), loading = new MockWork("empty")
  loading.read = ((work) => () => work)({ ...none.read(), loading: true })
  expect(await says(loading, gmail, { type: "feed", items: [] })).toBe(false)
  expect(await says(none, gmail)).toBe(false)
  expect(await says(none, gmail, { type: "feed", items: [], partial: ["gmail"] })).toBe(false)
  expect(await says(source, gmail, { type: "feed", items: [] })).toBe(false)
  const pending = { type: "feed", items: [mail(1, { reply_expected: null })], mail: [{ ...mail(1), mail_kind: "person", matters: true, reply_expected: null }] }
  expect(await says(none, gmail, pending)).toBe(false)
  expect(await says(none, gmail, { type: "feed", items: [mail(1, { reply_expected: null })], mail: [] })).toBe(false)
  expect(await says(none, gmail, { type: "feed", items: [], mail: [{ ...mail(1), mail_kind: "person", matters: true, reply_expected: null }] })).toBe(true)
  expect(await says(none, gmail, { type: "feed", items: [] })).toBe(true)
  writeSnapshot({ v: 2, key: "preview", feed: { at: Date.now() - 60_000, items: [], partial: [] }, apps: { at: Date.now() - 60_000, items: gmail.apps as ConnectedApp[] } })
  expect(await says(none)).toBe(false)
  writeSnapshot({ v: 2, key: "preview", feed: { at: Date.now() - 60_000, items: [], partial: [] }, apps: { at: Date.now() - 60_000, items: gmail.apps as ConnectedApp[] } })
  const paused = await open("needs", loading, { type: "paused", paused: true })
  expect(paused.querySelector('main [data-slot="skeleton"]')).toBeNull()
  close()
  const nothingSaved = await open("needs", loading, { type: "paused", paused: true })
  expect(nothingSaved.querySelector('main [data-slot="skeleton"]')).toBeNull()
})

it("shows what's coming up once: beside Home when there's room, in it when there isn't, and not at all with nothing dated", async () => {
  const [first] = mockCardOffers(Date.now()), card = { ...first, card: { ...first.card!, ends_at: Date.now() + 86_400_000 } }
  const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get")
  for (const [room, suggestions, column, main] of [[1080, [card], 1, 0], [1079, [card], 0, 1], [1080, [], 0, 0]] as const) {
    width.mockReturnValue(room)
    const el = await open(undefined, source, gmail, { type: "suggestions", suggestions })
    const shown = [...el.querySelectorAll('[aria-label="Coming up"]')]
    expect([shown.filter((s) => s.closest('aside[aria-label^="Coming up"]')).length, shown.filter((s) => s.closest("[data-home]")).length]).toEqual([column, main])
    expect(Boolean(el.querySelector('[aria-label="What Remy did"]'))).toBe(room === 1080)
    close()
  }
  width.mockRestore()
})

it("keeps the card he opened and what he unticked when Coming up moves to the other column", async () => {
  const [first] = mockCardOffers(Date.now()), card = { ...first, card: { ...first.card!, ends_at: Date.now() + 86_400_000 } }
  const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1080), resized = new Set<() => void>()
  vi.stubGlobal("ResizeObserver", class { constructor(private run: () => void) {} observe() { resized.add(this.run) } unobserve() {} disconnect() { resized.delete(this.run) } })
  const el = await open(undefined, source, gmail, { type: "suggestions", suggestions: [card] })
  const coming = () => el.querySelector('[aria-label="Coming up"]')!
  act(() => coming().querySelector<HTMLElement>("button[aria-expanded]")!.click())
  const box = () => coming().querySelector<HTMLElement>('[role="checkbox"]')!
  expect(box().getAttribute("aria-checked")).toBe("true")
  act(() => box().click())
  box().focus()
  for (const [room, inside] of [[1079, "[data-home]"], [1080, "aside"]] as const) {
    width.mockReturnValue(room)
    act(() => { for (const run of [...resized]) run() })
    expect(coming().closest(inside)).not.toBeNull()
    expect(coming().querySelector("button[aria-expanded]")!.getAttribute("aria-expanded")).toBe("true")
    expect(box().getAttribute("aria-checked")).toBe("false")
    expect(document.activeElement).toBe(box())
  }
  width.mockRestore()
  vi.unstubAllGlobals()
})

it("lists in Today his to-dos due today or overdue, to tick off and take back", async () => {
  const work = new MockWork("empty"), now = new Date()
  work.delay = 0
  const due = (days: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, 23, 59, 59).getTime()
  for (const [title, days] of [["Water the plants", 0], ["Return the drill", -2], ["Order filters", 1]] as const) await work.run({ type: "issue.create", title, patch: { due: due(days) } })
  await work.run({ type: "issue.create", title: "Someday" })
  const el = await open(undefined, work)
  const list = () => el.querySelector('[aria-label$="to-dos with a due date"]')!
  const rows = () => [...list().querySelectorAll("li")].map((li) => li.querySelector('[aria-label*=", "]')!.getAttribute("aria-label"))
  expect(rows()).toEqual(["Return the drill, overdue", "Water the plants, due Today"])
  const tick = () => act(async () => { list().querySelector<HTMLButtonElement>('[aria-label="Complete Water the plants"]')!.click(); await new Promise((r) => setTimeout(r, 10)) })
  const state = () => work.read().issues.find((i) => i.title === "Water the plants")!.state
  await tick()
  expect(state()).toBe("done")
  expect(list().querySelector('[aria-label="Complete Water the plants"]')!.getAttribute("aria-pressed")).toBe("true")
  await tick()
  expect(state()).toBe("todo")
  await act(async () => { await work.run({ type: "issue.update", issue: work.read().issues.find((i) => i.title === "Water the plants")!.id, patch: { state: "canceled" } }); await new Promise((r) => setTimeout(r, 600)) })
  expect(rows()).toEqual(["Return the drill, overdue"])
})

it("lists a to-do for the whole day, one with a time and one from another app once each, and only one of his own rings", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 23, 13) })
  try {
    const work = new MockWork("empty"), at = (day: number, hour: number) => new Date(2026, 11, day, hour).getTime()
    work.delay = 0
    const add = async (title: string, due?: number, remind?: number) => {
      const { id } = await work.run({ type: "issue.create", title, patch: { due } }) as { id: string }
      if (remind) await work.run({ type: "issue.remind", issue: id, at: remind })
    }
    await add("Pay rent", dueAt("2026-12-23", ""), at(23, 12))
    await add("Call the bank", at(23, 16), at(23, 15))
    await add("Buy stamps", at(23, 9))
    await add("Pack", at(25, 9), at(23, 18))
    await add("Tidy the desk", dueAt("2026-12-23", ""))
    await add("Order filters", dueAt("2026-12-24", ""))
    const lists = [{ id: "l", name: "Home", source: "todoist", account: "", writable: true }]
    const tasks = [{ id: "a", list: "l", title: "Water the plants", due: at(23, 0), due_all_day: true, done: false }, { id: "b", list: "l", title: "Send the form", due: at(23, 17), done: false }]
    const read = work.read.bind(work), theirs = tasks.map((t) => task(t as Task, lists as TaskList[]))
    let seen = read(), joined = { ...seen, issues: [...seen.issues, ...theirs] }
    work.read = () => { if (read() !== seen) joined = { ...(seen = read()), issues: [...seen.issues, ...theirs] }; return joined }
    const el = await open(undefined, work, { type: "tasks", lists, tasks })
    const labels = (within: string) => [...el.querySelectorAll(within + " li")].map((li) => li.querySelector('[aria-label*=", "]')?.getAttribute("aria-label") ?? li.textContent)
    expect(labels('[aria-label$="to-dos with a due date"]')).toEqual(["Water the plants, due Today", "Buy stamps, overdue", "Call the bank, due 4:00 PM", "Send the form, due 5:00 PM", "Tidy the desk, due Today", "Pack, due Fri"])
    const due = el.querySelector('[aria-label="Reminders"]')!
    expect(due.textContent).toContain("Pay rent")
    expect(due.textContent).not.toMatch(/Call the bank|Water the plants|Send the form/)
    for (const title of ["Pay rent", "Water the plants", "Send the form"]) expect(el.querySelector("main")!.textContent!.split(title)).toHaveLength(2)
  } finally { vi.useRealTimers() }
})

it("puts a reminder above everything at its time, until he says done or snoozes it", async () => {
  const work = new MockWork("empty")
  work.delay = 0
  const make = async (title: string, at: number) => {
    const { id } = await work.run({ type: "issue.create", title }) as { id: string }
    await work.run({ type: "issue.remind", issue: id, at })
    return id
  }
  const now = Date.now(), MIN = 60_000
  const mom = await make("Call mom", now - 5 * MIN), soon = await make("Take the bread out", now + 400)
  await make("Next week", now + 7 * 24 * 60 * MIN)
  const el = await open(undefined, work)
  const due = () => [...el.querySelectorAll('[aria-label="Reminders"] li')].map((li) => li.querySelector(".text-body")!.textContent)
  const press = (label: string) => act(async () => { document.querySelector<HTMLElement>(`[aria-label="${label}"]`)!.click(); await new Promise((r) => setTimeout(r, 10)) })
  const of = (id: string) => work.read().issues.find((i) => i.id === id)!
  expect(due()).toEqual(["Call mom"])
  expect(el.querySelector("main")!.textContent).not.toContain("Next week")
  await act(async () => { await new Promise((r) => setTimeout(r, 600)) })
  expect(due()).toEqual(["Call mom", "Take the bread out"])
  const run = vi.spyOn(work, "run")
  await press("Snooze Call mom")
  await act(async () => { [...document.querySelectorAll<HTMLElement>("[cmdk-item]")].find((n) => n.textContent!.startsWith("In 1 hour"))!.click(); await new Promise((r) => setTimeout(r, 10)) })
  expect(run.mock.lastCall![0]).toMatchObject({ type: "issue.remind", issue: mom, was: now - 5 * MIN })
  expect(Math.abs(of(mom).remind_at! - now - 60 * MIN)).toBeLessThan(10_000)
  expect(due()).toEqual(["Take the bread out"])
  await press("Done: Take the bread out")
  expect(of(soon).state).toBe("done")
  expect(due()).toEqual([])
})

it("offers this evening only while it is still ahead", () => {
  const labels = (hour: number) => snoozes(new Date(2027, 2, 9, hour, 30).getTime()).map((s) => s.label)
  expect(labels(12)).toEqual(["In 10 minutes", "In 1 hour", "This evening", "Tomorrow morning"])
  expect(labels(17)).toEqual(["In 10 minutes", "In 1 hour", "Tomorrow morning"])
  expect(snoozes(new Date(2027, 2, 13, 20, 0).getTime()).at(-1)!.at).toBe(new Date(2027, 2, 14, 9, 0).getTime())
})

it("lets him set, move and take away a reminder on a to-do, only for a time to come", async () => {
  const work = new MockWork("empty")
  work.delay = 0
  const due = new Date(2100, 2, 9, 23, 59, 59).getTime()
  const { id } = await work.run({ type: "issue.create", title: "Water the plants", patch: { due } }) as { id: string }
  const el = await open("todos", work)
  const at = () => work.read().issues.find((i) => i.id === id)!.remind_at
  const press = (label: string) => act(async () => { [...document.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent)!.startsWith(label))!.click(); await new Promise((r) => setTimeout(r, 10)) })
  const field = (label: string) => document.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!
  const type = (label: string, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(label), value)
    field(label).dispatchEvent(new Event("input", { bubbles: true }))
  })
  await act(async () => { [...el.querySelectorAll<HTMLElement>("main *")].find((n) => !n.children.length && n.textContent === "Water the plants")!.click() })
  await press("Remind me")
  expect([field("Reminder date").value, field("Reminder time").value]).toEqual(["2100-03-09", "09:00"])
  await press("Save")
  expect(at()).toBe(new Date(2100, 2, 9, 9, 0).getTime())
  expect(work.read().issues.find((i) => i.id === id)!.due).toBe(due)
  await press("Change reminder")
  await type("Reminder date", "2020-01-01")
  expect(document.body.textContent).toContain("That time has passed.")
  await press("Save")
  expect(at()).toBe(new Date(2100, 2, 9, 9, 0).getTime())
  await press("Remove reminder")
  expect(at()).toBeUndefined()
})

it("starts a reminder at a time still to come, and says when notifications are off", async () => {
  const work = new MockWork("empty")
  work.delay = 0
  const today = new Date().setHours(0, 1, 0, 0)
  const { id } = await work.run({ type: "issue.create", title: "Water the plants", patch: { due: today } }) as { id: string }
  const el = await open("todos", work, { type: "settings", settings: { appOnly: true, hotkey: "", apps: [], notifications_off: true } })
  const button = (label: string) => [...document.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent)!.startsWith(label))
  const press = (label: string) => act(async () => { button(label)!.click(); await new Promise((r) => setTimeout(r, 10)) })
  await act(async () => { [...el.querySelectorAll<HTMLElement>("main *")].find((n) => !n.children.length && n.textContent === "Water the plants")!.click() })
  expect(document.body.textContent).not.toContain("Notifications are off")
  await press("Remind me")
  expect(document.body.textContent).not.toContain("That time has passed.")
  await press("Save")
  expect(work.read().issues.find((i) => i.id === id)!.remind_at).toBeGreaterThan(Date.now())
  expect(document.body.textContent).toContain("Notifications are off for Remy.")
  await press("Turn on…")
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "permission.request", app: "Notifications" }))
})

it("lets him give a to-do a day and a time, and take them off again", async () => {
  const work = new MockWork("empty")
  work.delay = 0
  const { id } = await work.run({ type: "issue.create", title: "Water the plants" }) as { id: string }
  const el = await open("todos", work)
  const due = () => work.read().issues.find((i) => i.id === id)!.due
  const press = (label: string) => act(async () => { [...document.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent)!.startsWith(label))!.click(); await new Promise((r) => setTimeout(r, 10)) })
  const type = (label: string, value: string) => act(async () => {
    const input = document.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  await act(async () => { [...el.querySelectorAll<HTMLElement>("main *")].find((n) => !n.children.length && n.textContent === "Water the plants")!.click() })
  await press("Add a date")
  await type("Due date", "2027-03-09")
  await press("Save")
  expect(due()).toBe(new Date(2027, 2, 9, 23, 59, 59).getTime())
  await press("Change due date")
  await type("Due time, optional", "16:30")
  await press("Save")
  expect(due()).toBe(new Date(2027, 2, 9, 16, 30).getTime())
  // Left as he found it, Save writes nothing over a day that was changed somewhere else meanwhile.
  await press("Change due date")
  const moved = new Date(2027, 2, 11, 9, 0).getTime()
  await act(async () => { await work.run({ type: "issue.update", issue: id, patch: { due: moved } }) })
  await press("Save")
  expect(due()).toBe(moved)
  // A save that doesn't go through leaves what he typed, to try again.
  await press("Change due date")
  await type("Due date", "2027-03-20")
  const refused = vi.spyOn(work, "run").mockRejectedValueOnce(new Error("Remy is offline."))
  await press("Save")
  expect(due()).toBe(moved)
  expect(document.querySelector<HTMLInputElement>('[aria-label="Due date"]')!.value).toBe("2027-03-20")
  await press("Save")
  expect(due()).toBe(new Date(2027, 2, 20, 9, 0).getTime())
  refused.mockRestore()
  await press("Change due date")
  await press("Remove date")
  expect(due()).toBeUndefined()
})
