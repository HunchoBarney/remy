// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MotionConfig } from "motion/react"
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Inbound, Outbound, PhoneCall } from "@/bridge/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { MockWork } from "@/work/mock"
import type { Work } from "@/work/model"
import { WorkProvider, WorkStore, type ArchiveHistory, type WorkSource } from "@/work/store"
import { Route, type Place } from "./route"
import { NextShell } from "./shell"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
vi.mock("@/lib/dither", () => ({ useDither: () => false }))
vi.mock("@/components/details", () => ({ DetailHost: () => null }))
vi.mock("@/views/home", () => ({ Home: ({ ask, decisions }: Record<string, React.ReactNode>) => <>{ask}{decisions}</> }))
vi.mock("@/views/inbox", () => ({ Inbox: ({ decisions }: Record<string, React.ReactNode>) => <>{decisions}</> }))

const AT = new Date(2026, 11, 21, 14, 0).getTime()
let root: Root | undefined
beforeAll(() => import("@/components/phone-cards"), 60_000)
beforeEach(() => { vi.useFakeTimers({ now: AT }) })
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; localStorage.clear(); vi.useRealTimers() })

const call = (extra: Partial<PhoneCall> = {}): PhoneCall => ({ id: "c1", direction: "out", kind: "business", who: "Juniper Room", number: "+14155550142", purpose: "ask if you have a table for two", action: "shown-1", state: "asking", at: AT, ...extra })
const asked = { id: "call_c1_shown-1", agent: "remy", kind: "call" as const, title: "Call Juniper Room?", yes: "Call", at: AT, thread: "thr_call_c1" }

async function open(start: PhoneCall, features = ["phone.v1"], archiveHistory?: WorkSource["archiveHistory"]) {
  const sent: Outbound[] = [], source = new MockWork("empty"), route = new Route()
  let receive: (message: Inbound) => void = () => {}
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (l) => { receive = l; return () => {} } })
  const work: Work = { ...source.read(), threads: [{ id: "ask", title: "Call Juniper Room", agent: "remy", at: AT, state: "running" }, { id: "thr_call_c1", title: "Call Juniper Room", agent: "remy", at: AT, state: "needs_you", parent: "ask" }], requests: [asked] }
  if (archiveHistory) {
    work.archived = [{ id: "past", title: "Return slots", project: "library", agent: "remy", state: "done", at: AT }]
    Object.assign(source, { archiveHistory })
  }
  source.read = () => work
  source.entries = (thread) => (thread === asked.thread ? entries : none)
  client.start()
  receive({ type: "features", types: features })
  receive({ type: "connection", state: "online" })
  const phone = { number: "+14155550100", pin_set: true, quiet: { from: "22:00", to: "08:00" }, call_me: true, other_phones: false, calls_for_you: true, day_minutes: 60, used_minutes: 12, calls: [start], requests: [] }
  const asks = sent.find((m) => m.type === "phone.get") as { id: string } | undefined
  if (asks) receive({ type: "phone", id: asks.id, phone })
  const el = document.body.appendChild(document.createElement("div"))
  root = createRoot(el)
  await act(async () => root!.render(<MotionConfig reducedMotion="always"><TooltipProvider><RemyProvider client={client}><WorkProvider store={new WorkStore(source, () => {})}><NextShell native={false} route={route} /></WorkProvider></RemyProvider></TooltipProvider></MotionConfig>))
  const main = () => el.querySelector("main")!
  const seen = (selector: string, within: Element = el) => [...within.querySelectorAll(selector)].filter((node) => !node.closest("[style*='display: none']"))
  return {
    sent, el,
    go: (place: Place) => act(async () => { route.go(place) }),
    push: (next: PhoneCall) => act(async () => receive({ type: "phone.call", call: next } as Inbound)),
    card: () => seen("[role=group][aria-label='Phone call: Juniper Room']", main()).length,
    line: () => seen("section[aria-label='Phone calls']").length,
    request: () => seen("article[aria-label='Call Juniper Room?']", main()).length,
    press: (name: string) => act(async () => { ([...el.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent) === name)!).click() }),
  }
}
const entries = [{ id: "e1", at: AT, kind: "request" as const, request: asked.id }]
const none: typeof entries = []

it("shows a call's card in every conversation and in Needs you, one line on the other pages, and asks for his yes once", async () => {
  const app = await open(call())
  for (const place of [{ area: "home", page: "chat", id: "ask" }, { area: "home", page: "chat", id: "thr_call_c1" }, { area: "home", page: "needs" }] as Place[]) {
    await app.go(place)
    expect([place.id ?? place.page, app.card(), app.line(), app.request()]).toEqual([place.id ?? place.page, 1, 0, 0])
    // A narrow window hides the conversation behind the terminal or changes, and the card must stay.
    expect(app.el.querySelector(".talk-grid [aria-label='Phone call: Juniper Room']")).toBeNull()
  }
  for (const place of [{ area: "home", page: "todos" }, { area: "home", page: "new" }, { area: "bots" }, { area: "mail" }] as Place[]) {
    await app.go(place)
    expect([place.page ?? place.area, app.card(), app.line()]).toEqual([place.page ?? place.area, 0, 1])
  }
})

it("counts a call once in the sidebar while it needs his yes or an answer", async () => {
  const app = await open(call())
  await app.go({ area: "home", page: "needs" })
  const counted = () => [...app.el.querySelectorAll("[role=navigation] button, nav button")].find((b) => b.textContent!.startsWith("Needs you"))!.textContent
  expect(counted()).toBe("Needs you1")
  await app.push(call({ state: "live", answered_at: AT }))
  expect(counted()).toBe("Needs you")
  await app.push(call({ state: "live", answered_at: AT, questions: [{ id: "q1", text: "Under what name?", expires_at: AT + 60_000 }] }))
  expect(counted()).toBe("Needs you1")
})

it("keeps one live call notice above archived Create and drops the transcript when leaving", async () => {
  const reads: { signal?: AbortSignal; answer: (history: ArchiveHistory) => void }[] = []
  const app = await open(call({ state: "live", answered_at: AT - 5_000 }), ["phone.v1"], (_, signal) =>
    new Promise((answer) => { reads.push({ signal, answer }) }))
  const archive = { area: "code", page: "archived", id: "past" } as const
  const log = () => app.el.querySelector("[role=log][aria-label='Archived conversation']")
  const note = (text: string) => ({ entries: [{ id: "n", kind: "notice" as const, at: AT, text }] })
  await app.go(archive)
  await act(async () => { await vi.dynamicImportSettled() })
  let earlier!: (history: ArchiveHistory) => void
  await act(async () => reads[0].answer({ ...note("First transcript"), earlier: () => new Promise((done) => { earlier = done }) }))
  expect(log()?.textContent).toContain("First transcript")
  expect([app.line(), app.card()]).toEqual([1, 0])
  const notice = app.el.querySelector("section[aria-label='Phone calls']")!
  expect(notice.querySelector("[aria-label='Phone call: Juniper Room. On the call']")).toBeTruthy()
  const hangUp = notice.querySelectorAll<HTMLButtonElement>("button[aria-label='Hang up on Juniper Room']")
  expect(hangUp).toHaveLength(1)
  expect(hangUp[0].disabled).toBe(false)
  expect(log()?.querySelector("textarea, [aria-label^='Hang up']")).toBeNull()
  await act(async () => [...log()!.querySelectorAll("button")].find((b) => b.textContent === "Earlier")!.click())
  expect(log()?.textContent).toContain("Loading earlier messages…")
  await app.go({ area: "home" })
  expect(reads[0].signal?.aborted).toBe(true)
  expect(log()).toBeNull()
  expect(app.el.textContent).not.toContain("First transcript")
  await app.go(archive)
  await act(async () => earlier(note("Late transcript")))
  expect(log()?.textContent).toContain("Loading conversation…")
  await act(async () => reads[1].answer(note("Fresh transcript")))
  expect(log()?.textContent).toContain("Fresh transcript")
  expect(app.el.textContent).not.toContain("Late transcript")
  expect(app.line()).toBe(1)
  expect(app.sent.filter((m) => m.type === "phone.call.stop" || m.type === "phone.call.answer")).toEqual([])
}, 30_000)

it("hangs up from any page, and leaves the result to Remy's own words in the thread", async () => {
  const app = await open(call({ state: "live", answered_at: AT - 5_000 }))
  await app.go({ area: "bots" })
  await app.press("Hang up on Juniper Room")
  expect(app.sent.filter((m) => m.type === "phone.call.stop")).toMatchObject([{ call: "c1" }])
  await app.go({ area: "home", page: "chat", id: "ask" })
  expect(app.card()).toBe(1)
  await app.push(call({ state: "done", outcome: "answered", summary: "Booked for two.", answered_at: AT - 5_000, ended_at: AT, seconds: 5 }))
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
  expect([app.card(), app.line()]).toEqual([0, 0])
})

it("keeps the thread's own question when there is no phone here to show a card", async () => {
  const app = await open(call(), [])
  await app.go({ area: "home", page: "chat", id: "thr_call_c1" })
  expect([app.card(), app.line(), app.request()]).toEqual([0, 0, 1])
})
