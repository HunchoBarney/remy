// @vitest-environment happy-dom
import { act, useState } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { mockCardOffers } from "@/bridge/mock-cards"
import { writeSnapshot } from "@/bridge/snapshot"
import type { ConnectedApp, Inbound } from "@/bridge/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { inHours } from "@/views/home"
import { MockWork } from "@/work/mock"
import { WorkProvider, WorkStore } from "@/work/store"
import { HomeArea, HomeSide } from "./home"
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

it("offers to draft a reply only while Needs you doesn't show one drafted, and keeps every other offer", async () => {
  const offer = (id: string, ...kinds: string[]) => ({ id: "gmail.next:" + id, kind: "offer", title: "Offer " + id, at: Date.now(), mail_actions: kinds.map((kind) => ({ kind, label: kind })) })
  const feed = { type: "feed", items: [mail(1, { draft: "Yes, Tuesday works." }), mail(2), mail(3, { draft: "Sounds good." })] }
  for (const [offered, seen] of [[offer("f1", "draft_reply"), false], [offer("f2", "draft_reply"), true], [offer("f3", "draft_reply", "reminder"), true]] as const) {
    const el = await open(undefined, source, gmail, feed, { type: "suggestions", suggestions: [offered] })
    expect(el.querySelector("main")!.textContent!.includes(offered.title)).toBe(seen)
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
    await vi.waitFor(async () => { await act(async () => {}); expect(main.querySelector("article[aria-label='Call Juniper Room?']")).toBeNull() })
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

it("reads in one order with his day beside it, and shows each thing once", async () => {
  // The made-up to-do is due in an hour, so late at night it would be tomorrow's.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 23, 9) })
  try {
    const work = new MockWork("live")
    const [first] = mockCardOffers(Date.now()), card = { ...first, card: { ...first.card!, ends_at: Date.now() + 86_400_000 } }
    const names = (el: HTMLElement) => [...el.querySelectorAll(".day-work section[aria-label]")].map((s) => s.getAttribute("aria-label")).filter((name) => ["Needs you", "Coming up", "What Remy did"].includes(name!))
    const el = await open(undefined, work, gmail, { type: "suggestions", suggestions: [card] })
    expect(names(el)).toEqual(["Needs you", "Coming up", "What Remy did"])
    const day = el.querySelector('aside[aria-label="Your day"]')!
    expect(el.querySelector(".day-work")!.nextElementSibling).toBe(day)
    for (const part of [".day-date", ".day-next", '[aria-label$="to-dos with a due date"]']) {
      expect(el.querySelectorAll(part)).toHaveLength(1)
      expect(day.querySelector(part)).not.toBeNull()
    }
    expect(day.querySelector(".day-gap")).toBeNull()
    close()
    expect(names(await open(undefined, work, gmail, { type: "suggestions", suggestions: [] }))).toEqual(["Needs you", "What Remy did"])
  } finally { vi.useRealTimers() }
})

it("keeps his to-dos to five rows and says how many more there are", async () => {
  const work = new MockWork("empty")
  work.delay = 0
  for (let n = 0; n < 8; n++) await work.run({ type: "issue.create", title: "To-do " + n, patch: { due: new Date().setHours(23, 59, 59, 0) } })
  const el = await open(undefined, work)
  const list = el.querySelector('[aria-label="Next 5 of 8 to-dos with a due date"]')!
  expect(list.querySelectorAll("li")).toHaveLength(5)
  expect(list.closest("section")!.textContent).toContain("3 more")
  // Ticking one off keeps it there to take back, and the next one comes up.
  await act(async () => { list.querySelector<HTMLButtonElement>('[aria-label^="Complete"]')!.click(); await new Promise((r) => setTimeout(r, 10)) })
  const after = el.querySelector('[aria-label="Next 5 of 7 to-dos with a due date"]')!
  expect(after.querySelectorAll("li")).toHaveLength(6)
  expect(after.closest("section")!.textContent).toContain("2 more")
})

it("follows now in the hours, except for a while after he scrolls them", async () => {
  const at = (hour: number, minute = 0) => new Date(2026, 11, 23, hour, minute)
  vi.useFakeTimers({ toFake: ["Date"], now: at(8) })
  try {
    const el = await open(undefined, new MockWork("empty"))
    const hours = el.querySelector('[role=region][aria-label="Today"]')!
    const pass = (time: Date) => act(async () => { vi.setSystemTime(time); window.dispatchEvent(new Event("focus")) })
    expect(hours.scrollTop).toBe(25)
    await pass(at(16))
    expect(hours.scrollTop).toBe(377)
    act(() => { hours.dispatchEvent(new Event("wheel")); hours.scrollTop = 0 })
    await pass(at(16, 14))
    expect(hours.scrollTop).toBe(0)
    await pass(at(16, 30))
    expect(hours.scrollTop).toBe(399)
  } finally { vi.useRealTimers() }
})

it("leaves an event out of the Next line only when the hours in view say what and when", () => {
  const start = new Date(2026, 11, 23).getTime(), at = (hour: number) => start + hour * 3_600_000
  const event = (id: string, from: number, to: number) => ({ id, calendar: "c", title: id, start: at(from), end: at(to) })
  const says = (now: number, ...events: ReturnType<typeof event>[]) => inHours(events[0], { agenda: [], calendar: { from: start, to: at(24), loading: false, calendars: [{ id: "c", name: "Work", color: "#000", shown: true }], events } } as unknown as Parameters<typeof inHours>[1], at(now))
  const lunch = event("lunch", 12, 13)
  expect(says(9, lunch)).toBe(true)
  expect(says(9, lunch, event("call", 12, 13))).toBe(true)
  expect(says(9, event("standup", 10, 10.5))).toBe(false)
  expect(says(8, event("dinner", 19, 21))).toBe(false)
  expect(says(9, lunch, event("b", 12, 13), event("c", 12, 13))).toBe(false)
  expect(says(23, event("late", 24.2, 25.2))).toBe(false)
  expect(inHours(undefined, { agenda: [], calendar: null }, at(9))).toBe(false)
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
